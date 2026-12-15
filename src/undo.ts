/**
 * The undo history: the last UNDO_DEPTH changes, newest last, each with the affected windows
 * as they were before it. Kept in the state directory so any process can undo another's change.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

import * as z from "zod";

import { WindowSchema } from "./protocol";

export const UNDO_DEPTH = 20;

const EntrySchema = z.object({
  command: z.string(),
  at: z.string(),
  windows: z.array(WindowSchema),
});
export type UndoEntry = z.output<typeof EntrySchema>;

const HistorySchema = z.object({ entries: z.array(EntrySchema) });

export class UndoHistory {
  constructor(private readonly file: string) {}

  entries(): UndoEntry[] {
    if (!existsSync(this.file)) return [];
    return HistorySchema.parse(JSON.parse(readFileSync(this.file, "utf8"))).entries;
  }

  /**
   * Adds an entry for a change about to run. It may briefly make UNDO_DEPTH + 1 entries, so a
   * change that turns out to change nothing can be dropped without losing the oldest one.
   */
  push(entry: UndoEntry): void {
    this.write([...this.entries().slice(-UNDO_DEPTH), entry]);
  }

  /** Keeps the newest UNDO_DEPTH entries, once the newest change has happened. */
  trim(): void {
    this.write(this.entries().slice(-UNDO_DEPTH));
  }

  latest(): UndoEntry | undefined {
    return this.entries().at(-1);
  }

  /** Removes the newest entry. */
  drop(): void {
    this.write(this.entries().slice(0, -1));
  }

  private write(entries: readonly UndoEntry[]): void {
    const temporary = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ entries }), { mode: 0o600 });
    renameSync(temporary, this.file);
  }
}
