/**
 * The undo history: the last UNDO_DEPTH changes, newest last. An arrangement records the
 * affected windows as they were before it, `open` the tabs it opened, and `close` the tabs it
 * closed. Kept in the state directory so any process can undo another's change.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

import * as z from "zod";

import { ClosedTabSchema, WindowSchema } from "./protocol";

export const UNDO_DEPTH = 20;

export enum EntryKind {
  Arrange = "arrange",
  Open = "open",
  Close = "close",
}

const Recorded = z.object({ command: z.string(), at: z.string() });

const EntrySchema = z.discriminatedUnion("kind", [
  Recorded.extend({ kind: z.literal(EntryKind.Arrange), windows: z.array(WindowSchema) }),
  Recorded.extend({
    kind: z.literal(EntryKind.Open),
    /** The page each tab opened on: undo closes only tabs still showing it. */
    tabs: z.array(z.object({ id: z.number().int(), url: z.string() })),
  }),
  Recorded.extend({ kind: z.literal(EntryKind.Close), tabs: z.array(ClosedTabSchema) }),
]);
export type UndoEntry = z.output<typeof EntrySchema>;

/** Entries written before entries had a kind are arrangements. */
const StoredEntrySchema = z.preprocess(
  (entry) =>
    entry !== null && typeof entry === "object" && !("kind" in entry)
      ? { ...entry, kind: EntryKind.Arrange }
      : entry,
  EntrySchema,
);

const HistorySchema = z.object({ entries: z.array(StoredEntrySchema) });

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

  /**
   * Points every entry at a reopened tab's new id, so undoing an earlier change still finds
   * the tab.
   */
  remapTabIds(ids: ReadonlyMap<number, number>): void {
    const to = (id: number) => ids.get(id) ?? id;
    this.write(
      this.entries().map((entry): UndoEntry => {
        switch (entry.kind) {
          case EntryKind.Arrange:
            return {
              ...entry,
              windows: entry.windows.map((window) => ({
                ...window,
                tabs: window.tabs.map((tab) => ({
                  ...tab,
                  id: to(tab.id),
                  openerTabId: tab.openerTabId === undefined ? undefined : to(tab.openerTabId),
                })),
              })),
            };
          case EntryKind.Open:
            return { ...entry, tabs: entry.tabs.map((tab) => ({ ...tab, id: to(tab.id) })) };
          case EntryKind.Close:
            return { ...entry, tabs: entry.tabs.map((tab) => ({ ...tab, id: to(tab.id) })) };
        }
      }),
    );
  }

  /** Replaces the newest entry, as a change or an undo learns what it did. */
  replaceLatest(entry: UndoEntry): void {
    this.write([...this.entries().slice(0, -1), entry]);
  }

  private write(entries: readonly UndoEntry[]): void {
    const temporary = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ entries }), { mode: 0o600 });
    renameSync(temporary, this.file);
  }
}
