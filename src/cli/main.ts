/**
 * The command. Exit codes: 0 done; 1 an error, a refusal, or Chrome not connected (nothing
 * changed, or the message says what did); 2 the change applied but the windows differ from
 * the plan afterwards.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import * as z from "zod";

import { HostClient, NotConnectedError, RemoteError, TimeoutError } from "../client";
import { describeError } from "../describe-error";
import { LayoutSchema, planApply } from "../layout";
import { acquireLock, commandOf } from "../lock";
import { createLogger, Echo } from "../logger";
import { COMMAND, LOGS_ENV, STEP_DELAY_ENV } from "../names";
import { ensurePrivateHome, lockPath, logsDir, socketPath, undoPath } from "../paths";
import {
  DestinationKind,
  PlanError,
  planEditGroup,
  planGroup,
  planMove,
  planUngroup,
  type Destination,
  type Plan,
} from "../plan";
import { GroupColor, type Snapshot } from "../protocol";
import { UndoHistory } from "../undo";
import {
  ChangeMode,
  OutcomeKind,
  PartialChangeError,
  runChange,
  type ChangeRequest,
  type Outcome,
} from "./change";
import { renderList, renderOutcome, renderStatus } from "./render";

/** How long one request to Chrome may take before the command gives up. */
const REQUEST_TIMEOUT_MS = 5000;
/** How long a change waits for another process's change to finish. */
const LOCK_WAIT_MS = 10_000;

enum Command {
  Status = "status",
  List = "list",
  Group = "group",
  Ungroup = "ungroup",
  Move = "move",
  EditGroup = "edit-group",
  Apply = "apply",
  Undo = "undo",
}

const USAGE = `usage: ${COMMAND} <command> [--json]

  status                                   whether Chrome is connected, and versions
  list                                     windows, groups and tabs
  group <tabId...> --title T [--color C]   add tabs to the group titled T, creating it
  ungroup <tabId...>                       take tabs out of their groups
  move <tabId...> (--index N | --after TAB | --to-group T) [--window W]
  edit-group <groupId> [--title T] [--color C] [--collapsed | --expanded]
  apply <layout.json> [--dry-run]          arrange one window by a layout file
  undo                                     revert the last change

colors: ${Object.values(GroupColor).join(", ")}`;

class UsageError extends Error {}

const log = createLogger({
  dir: logsDir(),
  dirEnvVar: LOGS_ENV,
  filePrefix: COMMAND,
  echo: Echo.None,
});

const IntArg = z.coerce.number().int();
const ColorArg = z.enum(GroupColor);

function ids(values: readonly string[], what: string): number[] {
  if (values.length === 0) throw new UsageError(`name at least one ${what}`);
  return values.map((value) => {
    const parsed = IntArg.safeParse(value);
    if (!parsed.success) throw new UsageError(`"${value}" is not a ${what}`);
    return parsed.data;
  });
}

function optionalInt(value: string | undefined, what: string): number | undefined {
  return value === undefined ? undefined : (ids([value], what)[0] ?? undefined);
}

function color(value: string | undefined): GroupColor | undefined {
  if (value === undefined) return undefined;
  const parsed = ColorArg.safeParse(value);
  if (!parsed.success) throw new UsageError(`unknown color "${value}"`);
  return parsed.data;
}

function parseCommand(value: string | undefined): Command {
  const command = Object.values(Command).find((candidate) => candidate === value);
  if (!command) throw new UsageError(value ? `unknown command "${value}"` : "name a command");
  return command;
}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      title: { type: "string" },
      color: { type: "string" },
      index: { type: "string" },
      after: { type: "string" },
      "to-group": { type: "string" },
      window: { type: "string" },
      collapsed: { type: "boolean" },
      expanded: { type: "boolean" },
      "dry-run": { type: "boolean", default: false },
    },
  });
}

type Args = ReturnType<typeof parse>;

function destination(values: Args["values"]): Destination {
  const given = [values.index, values.after, values["to-group"]].filter((v) => v !== undefined);
  if (given.length !== 1) throw new UsageError("name exactly one of --index, --after, --to-group");
  if (values.index !== undefined) {
    return { kind: DestinationKind.Index, index: optionalInt(values.index, "index") ?? 0 };
  }
  if (values.after !== undefined) {
    return { kind: DestinationKind.After, tabId: optionalInt(values.after, "tab id") ?? 0 };
  }
  return { kind: DestinationKind.Group, title: values["to-group"] ?? "" };
}

function readLayout(file: string | undefined) {
  if (!file) throw new UsageError("name a layout file");
  const text = (() => {
    try {
      return readFileSync(file, "utf8");
    } catch (error) {
      throw new UsageError(`cannot read ${file}: ${describeError(error)}`);
    }
  })();
  const parsed = LayoutSchema.safeParse(
    (() => {
      try {
        return JSON.parse(text);
      } catch {
        throw new UsageError(`${file} is not JSON`);
      }
    })(),
  );
  if (!parsed.success)
    throw new UsageError(`${file} is not a layout: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** The plan and mode for a command that changes tabs. */
function changeRequest(
  command:
    | Command.Group
    | Command.Ungroup
    | Command.Move
    | Command.EditGroup
    | Command.Apply
    | Command.Undo,
  { values, positionals }: Args,
): ChangeRequest {
  const operands = positionals.slice(1);
  const apply = (planner: (snapshot: Snapshot) => Plan): ChangeRequest => ({
    mode: ChangeMode.Apply,
    planner,
  });
  switch (command) {
    case Command.Group: {
      if (!values.title) throw new UsageError("group needs --title");
      const title = values.title;
      const tabIds = ids(operands, "tab id");
      const groupColor = color(values.color);
      return apply((snapshot) => planGroup(snapshot, tabIds, title, groupColor));
    }
    case Command.Ungroup: {
      const tabIds = ids(operands, "tab id");
      return apply((snapshot) => planUngroup(snapshot, tabIds));
    }
    case Command.Move: {
      const tabIds = ids(operands, "tab id");
      const to = destination(values);
      const windowId = optionalInt(values.window, "window id");
      return apply((snapshot) => planMove(snapshot, tabIds, to, windowId));
    }
    case Command.EditGroup: {
      const [groupId, ...extra] = ids(operands, "group id");
      if (groupId === undefined || extra.length > 0) throw new UsageError("name one group id");
      if (values.collapsed && values.expanded)
        throw new UsageError("--collapsed or --expanded, not both");
      const collapsed = values.collapsed ? true : values.expanded ? false : undefined;
      const changes = { title: values.title, color: color(values.color), collapsed };
      if (Object.values(changes).every((value) => value === undefined)) {
        throw new UsageError("name a change: --title, --color, --collapsed or --expanded");
      }
      return apply((snapshot) => planEditGroup(snapshot, groupId, changes));
    }
    case Command.Apply: {
      const layout = readLayout(operands[0]);
      return {
        mode: values["dry-run"] ? ChangeMode.DryRun : ChangeMode.Apply,
        planner: (snapshot) => planApply(snapshot, layout),
      };
    }
    case Command.Undo:
      return { mode: ChangeMode.Undo };
  }
}

async function withLock<T>(work: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    const lock = acquireLock(lockPath(), (pid) => commandOf(pid)?.includes(COMMAND) ?? false);
    if (lock.acquired) {
      try {
        return await work();
      } finally {
        lock.release();
      }
    }
    if (Date.now() > deadline) {
      throw new PlanError(`another ${COMMAND} change (pid ${lock.holderPid}) is still running`);
    }
    await Bun.sleep(100);
  }
}

function stepDelay(): () => Promise<void> {
  const ms = Number(process.env[STEP_DELAY_ENV] ?? 0);
  return ms > 0 ? () => Bun.sleep(ms) : async () => {};
}

type Printed = { text: string; json: unknown; exitCode: number };

function outcomeExit(outcome: Outcome): number {
  switch (outcome.kind) {
    case OutcomeKind.Refused:
      return 1;
    case OutcomeKind.Planned:
      return 0;
    case OutcomeKind.Applied:
      return outcome.mismatches.length > 0 ? 2 : 0;
  }
}

async function run(args: Args): Promise<Printed> {
  const command = parseCommand(args.positionals[0]);
  if (args.values["dry-run"] && command !== Command.Apply) {
    throw new UsageError("--dry-run works with apply only");
  }
  // Parse every argument before connecting, so a usage error never waits on Chrome.
  const request =
    command === Command.Status || command === Command.List
      ? undefined
      : changeRequest(command, args);
  ensurePrivateHome();
  const client = await HostClient.connect(socketPath(), REQUEST_TIMEOUT_MS);
  try {
    switch (command) {
      case Command.Status: {
        const status = await client.status();
        // A round trip through the extension: the host alone answering proves nothing.
        const snapshot = await client.snapshot();
        const counts = {
          windows: snapshot.windows.length,
          tabs: snapshot.windows.reduce((sum, window) => sum + window.tabs.length, 0),
        };
        return {
          text: renderStatus(status, counts),
          json: { ...status, ...counts },
          exitCode: 0,
        };
      }
      case Command.List: {
        const snapshot = await client.snapshot();
        return { text: renderList(snapshot), json: snapshot, exitCode: 0 };
      }
      case Command.Group:
      case Command.Ungroup:
      case Command.Move:
      case Command.EditGroup:
      case Command.Apply:
      case Command.Undo: {
        if (!request) throw new Error("unreachable: a change command without a request");
        const deps = {
          api: client,
          history: new UndoHistory(undoPath()),
          pace: stepDelay(),
          now: () => new Date(),
        };
        const outcome = await withLock(() => runChange(deps, args.positionals.join(" "), request));
        log.info("change", { command, kind: outcome.kind, exitCode: outcomeExit(outcome) });
        return { text: renderOutcome(outcome), json: outcome, exitCode: outcomeExit(outcome) };
      }
    }
  } finally {
    client.close();
  }
}

function errorExit(error: unknown, json: boolean): number {
  const known =
    error instanceof UsageError ||
    error instanceof PlanError ||
    error instanceof NotConnectedError ||
    error instanceof TimeoutError ||
    error instanceof RemoteError ||
    error instanceof PartialChangeError;
  const message = describeError(error);
  log.error("command failed", { error: message, known });
  if (json) console.log(JSON.stringify({ error: message }));
  console.error(`${COMMAND}: ${message}`);
  if (error instanceof UsageError) console.error(`\n${USAGE}`);
  return 1;
}

async function main(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  try {
    const args = parse(argv);
    if (args.values.help || args.positionals.length === 0) {
      console.log(USAGE);
      return args.values.help ? 0 : 1;
    }
    const printed = await run(args);
    console.log(args.values.json ? JSON.stringify(printed.json, null, 2) : printed.text);
    return printed.exitCode;
  } catch (error) {
    return errorExit(
      error instanceof TypeError && "code" in error ? new UsageError(error.message) : error,
      json,
    );
  }
}

process.exitCode = await main(process.argv.slice(2));
