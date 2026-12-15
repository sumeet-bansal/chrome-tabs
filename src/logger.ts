/**
 * The repo's structured logger: pino writing JSONL through a weekly file destination.
 *
 * `logger.info("static message", { params })` — the message is a stable, grep-able string;
 * everything variable rides in `params`. Each call writes one line of
 * `{ level, time, msg, ...params }` to `<dir>/<prefix>-<monday>.<extension>`.
 *
 * Weeks start Monday 06:00 America/New_York, so a late Sunday-night run stays in its week's
 * file. The destination opens the current week's file, reopens it when the week turns, and,
 * each time it opens one, prunes all but the newest `retentionWeeks` files (default
 * DEFAULT_RETENTION_WEEKS; `KEEP_ALL_WEEKS` never prunes). Logging never
 * throws: a file it cannot open or write degrades to the console (or stderr) only. Only
 * `createLogger` throws, on a `retentionWeeks` that is neither a positive integer nor
 * `KEEP_ALL_WEEKS`.
 */
import fs from "node:fs";
import path from "node:path";
import { TZDate } from "@date-fns/tz";
import { addHours, format, isBefore, previousMonday, startOfDay, subWeeks } from "date-fns";
import pino from "pino";

import { describeError } from "./describe-error";

const DEFAULT_RETENTION_WEEKS = 8;
/** `retentionWeeks` value for a logger whose weekly files are never pruned. */
export const KEEP_ALL_WEEKS = "all";
const WEEK_START_HOUR = 6; // Monday 06:00 America/New_York
const WEEK_ZONE = "America/New_York";
// The week can only turn once a week; re-derive the file at most once a minute.
const LABEL_CHECK_MS = 60_000;

export type LogParams = Record<string, unknown>;
export type LogLevel = "debug" | "info" | "warn" | "error";
export type Logger = Record<LogLevel, (msg: string, params?: LogParams) => void>;

/** Where each log line is echoed besides its file. */
export enum Echo {
  /** The file only. */
  None = "none",
  /** Info and debug to stdout, warn and error to stderr. */
  Console = "console",
  /** Every level to stderr, for a CLI whose stdout is its product. */
  Stderr = "stderr",
}

export type LoggerOptions = {
  /** Default log directory (the component's gitignored `logs/`). */
  dir: string;
  /** Env var that overrides `dir`, read on every write; tests point it at a temp dir. */
  dirEnvVar: string;
  /** File name prefix: files are `<prefix>-<yyyy-MM-dd>.<extension>`. */
  filePrefix: string;
  /** File extension without the dot. */
  extension?: "jsonl" | "log";
  /** Where a readable rendering of each line also goes (default `Echo.Console`). */
  echo?: Echo;
  /**
   * How many weekly files of the prefix to keep, newest first: a positive integer (default
   * DEFAULT_RETENTION_WEEKS), or `KEEP_ALL_WEEKS` to keep every file. Any other value makes
   * `createLogger` throw.
   */
  retentionWeeks?: number | typeof KEEP_ALL_WEEKS;
};

/** The week's Monday (yyyy-MM-dd), where a week starts Monday 06:00 America/New_York. */
export function weekLabel(now: number = Date.now()): string {
  const local = new TZDate(now, WEEK_ZONE);
  // previousMonday is strict (a Monday maps to the Monday before), so anchor a day ahead:
  // Tuesday through the next Monday all map back to the enclosing week's Monday.
  const monday = previousMonday(addHours(startOfDay(local), 24));
  const weekStart = addHours(startOfDay(monday), WEEK_START_HOUR);
  return format(isBefore(local, weekStart) ? subWeeks(monday, 1) : monday, "yyyy-MM-dd");
}

/** Deletes all but the newest `keep` weekly files for the prefix; best-effort. */
export function pruneWeeklyFiles(
  dir: string,
  filePrefix: string,
  extension: string,
  keep: number,
): void {
  const weekly = new RegExp(`^${filePrefix}-\\d{4}-\\d{2}-\\d{2}\\.${extension}$`);
  try {
    const files = fs
      .readdirSync(dir)
      .filter((name) => weekly.test(name))
      .toSorted();
    for (const name of files.slice(0, Math.max(0, files.length - keep))) {
      fs.rmSync(path.join(dir, name), { force: true });
    }
  } catch {
    // Retention is best-effort; never let pruning take down logging.
  }
}

function writeStderr(text: string): void {
  try {
    process.stderr.write(text);
  } catch {
    // stderr gone too — nothing left to do
  }
}

export function createLogger({
  dir,
  dirEnvVar,
  filePrefix,
  extension = "jsonl",
  echo = Echo.Console,
  retentionWeeks = DEFAULT_RETENTION_WEEKS,
}: LoggerOptions): Logger {
  // Fails at startup: a retention below 1 would prune the file the logger just opened.
  if (
    retentionWeeks !== KEEP_ALL_WEEKS &&
    !(Number.isInteger(retentionWeeks) && retentionWeeks >= 1)
  ) {
    throw new Error(
      `retentionWeeks must be a positive integer or KEEP_ALL_WEEKS, got ${String(retentionWeeks)}`,
    );
  }
  let openFile: string | undefined;
  // The file whose open last failed: not retried, and not reported again, until the week or
  // directory changes the path.
  let failedFile: string | undefined;
  let sink: pino.Logger | undefined;
  let destination: ReturnType<typeof pino.destination> | undefined;
  let label = "";
  let labelCheckedAt = 0;

  // The pino logger writing to this week's file, or undefined when it can't be opened.
  function currentSink(): pino.Logger | undefined {
    const now = Date.now();
    if (now - labelCheckedAt > LABEL_CHECK_MS) {
      labelCheckedAt = now;
      label = weekLabel(now);
    }
    const target = process.env[dirEnvVar] || dir;
    const file = path.join(target, `${filePrefix}-${label}.${extension}`);
    if (file === openFile) return sink;
    if (file === failedFile) return undefined;
    try {
      const next = pino.destination({ dest: file, sync: true, mkdir: true });
      // A write error (ENOSPC, EIO) degrades logging to stderr instead of crashing the process.
      next.on("error", (error: Error) => writeStderr(`log sink error: ${error.message}\n`));
      const previous = destination;
      sink = pino(
        {
          level: "debug",
          base: undefined,
          timestamp: pino.stdTimeFunctions.isoTime,
          formatters: { level: (level) => ({ level }) },
        },
        next,
      );
      destination = next;
      openFile = file;
      failedFile = undefined;
      // Release last week's descriptor so pruning reclaims the file.
      previous?.end();
      if (retentionWeeks !== KEEP_ALL_WEEKS) {
        pruneWeeklyFiles(target, filePrefix, extension, retentionWeeks);
      }
    } catch (error) {
      failedFile = file;
      writeStderr(`log file unavailable: ${describeError(error)}\n`);
      return undefined;
    }
    return sink;
  }

  function render(msg: string, params?: LogParams): string {
    return params && Object.keys(params).length > 0 ? `${msg} ${JSON.stringify(params)}` : msg;
  }

  function echoLine(level: LogLevel, msg: string, params?: LogParams): void {
    switch (echo) {
      case Echo.None:
        return;
      case Echo.Console:
        if (level === "warn" || level === "error") console.error(render(msg, params));
        else console.log(render(msg, params));
        return;
      case Echo.Stderr:
        console.error(render(msg, params));
        return;
    }
  }

  function emit(level: LogLevel, msg: string, params?: LogParams): void {
    try {
      echoLine(level, msg, params);
    } catch {
      // An unserializable param (a cycle, a BigInt) never propagates out of a log call.
    }
    try {
      currentSink()?.[level](params ?? {}, msg);
    } catch {
      // A failed write never propagates out of a log call.
    }
  }

  return {
    debug: (msg, params) => emit("debug", msg, params),
    info: (msg, params) => emit("info", msg, params),
    warn: (msg, params) => emit("warn", msg, params),
    error: (msg, params) => emit("error", msg, params),
  };
}
