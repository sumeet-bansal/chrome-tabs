import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { extensionId } from "../../src/install";
import { GroupColor, NO_GROUP } from "../../src/protocol";
import {
  assertContiguous,
  outsideRuns,
  runAt,
  unusedColor,
  verifyTargets,
  type Slot,
  type WindowTarget,
} from "../../src/target";
import { EntryKind, UNDO_DEPTH, UndoHistory } from "../../src/undo";
import { group, snapshot, tab, window } from "./fixtures";
import { removeTempDirs, tempDir } from "../temp-dirs";

afterAll(removeTempDirs);

const slots = (...keys: (string | undefined)[]): Slot[] =>
  keys.map((groupKey, i) => ({ tabId: i + 1, groupKey }));

describe("runs", () => {
  const row = slots(undefined, "a", "a", "a", undefined);
  test.each([
    [0, undefined, 0],
    [1, undefined, 1],
    [2, "a", 4],
    [3, "a", 4],
    [4, undefined, 4],
    [5, undefined, 5],
  ])("index %d", (index, run, outside) => {
    expect(runAt(row, index)).toBe(run);
    expect(outsideRuns(row, index)).toBe(outside);
  });
});

test("a split group is a planning error", () => {
  const split: WindowTarget = { windowId: 1, slots: slots("a", undefined, "a"), groups: [] };
  expect(() => assertContiguous(split)).toThrow(/split/);
  expect(() => assertContiguous({ ...split, slots: slots("a", "a", "b") })).not.toThrow();
});

test("unusedColor takes the first color the window lacks", () => {
  expect(unusedColor([])).toBe(GroupColor.Grey);
  expect(unusedColor([{ color: GroupColor.Grey }])).toBe(GroupColor.Blue);
  expect(unusedColor(Object.values(GroupColor).map((color) => ({ color })))).toBe(GroupColor.Grey);
});

describe("verifyTargets", () => {
  const target: WindowTarget = {
    windowId: 1,
    slots: [
      { tabId: 1, groupKey: "k" },
      { tabId: 2, groupKey: "k" },
      { tabId: 3, groupKey: undefined },
    ],
    groups: [{ key: "k", existingId: 7, title: "A", color: GroupColor.Red, collapsed: false }],
  };
  const ids = new Map([["k", 7]]);
  const good = window(
    1,
    [tab(1, { groupId: 7 }), tab(2, { groupId: 7 }), tab(9), tab(3)],
    [group(7, "A", { color: GroupColor.Red })],
  );

  test("accepts the target, ignoring tabs it does not name", () => {
    expect(verifyTargets([target], ids, snapshot(good))).toEqual([]);
  });

  test("ignores closed tabs", () => {
    const closed = window(
      1,
      [tab(1, { groupId: 7 }), tab(3)],
      [group(7, "A", { color: GroupColor.Red })],
    );
    expect(verifyTargets([target], ids, snapshot(closed))).toEqual([]);
  });

  test.each([
    [
      "order",
      window(
        1,
        [tab(2, { groupId: 7 }), tab(1, { groupId: 7 }), tab(3)],
        [group(7, "A", { color: GroupColor.Red })],
      ),
    ],
    [
      "membership",
      window(
        1,
        [tab(1, { groupId: 7 }), tab(2), tab(3)],
        [group(7, "A", { color: GroupColor.Red })],
      ),
    ],
    [
      "group color",
      window(1, [tab(1, { groupId: 7 }), tab(2, { groupId: 7 }), tab(3)], [group(7, "A")]),
    ],
    ["window", window(2, [tab(1), tab(2), tab(3)])],
  ])("reports a wrong %s", (_name, actual) => {
    expect(verifyTargets([target], ids, snapshot(actual)).length).toBeGreaterThan(0);
  });

  test("reports a group that has tabs but could not be read", () => {
    const unreadable = window(1, [tab(1, { groupId: 7 }), tab(2, { groupId: 7 }), tab(3)]);
    expect(verifyTargets([target], ids, snapshot(unreadable))).toEqual([
      "group 7 has tabs but could not be read",
    ]);
  });

  test("reports a tab that is in another window", () => {
    const moved = snapshot(
      window(
        1,
        [tab(1, { groupId: 7 }), tab(2, { groupId: 7 })],
        [group(7, "A", { color: GroupColor.Red })],
      ),
      window(2, [tab(3, { groupId: NO_GROUP })], [], false),
    );
    expect(verifyTargets([target], ids, moved)).toEqual(["tab 3 is not in window 1"]);
  });
});

test("the undo history keeps the newest entries up to its depth", () => {
  const history = new UndoHistory(join(tempDir("ct-undo-"), "undo.json"));
  expect(history.latest()).toBeUndefined();
  for (let i = 0; i < UNDO_DEPTH + 5; i++) {
    history.push({ kind: EntryKind.Arrange, command: `c${i}`, at: "t", windows: [] });
    history.trim();
  }
  expect(history.entries()).toHaveLength(UNDO_DEPTH);
  // A change that changed nothing is dropped without costing the oldest entry.
  history.push({ kind: EntryKind.Arrange, command: "no-op", at: "t", windows: [] });
  history.drop();
  expect(history.entries()).toHaveLength(UNDO_DEPTH);
  expect(history.entries()[0]?.command).toBe("c5");
  expect(history.latest()?.command).toBe(`c${UNDO_DEPTH + 4}`);
  history.drop();
  expect(history.latest()?.command).toBe(`c${UNDO_DEPTH + 3}`);
});

test("entries written before entries had a kind read as arrangements", () => {
  const file = join(tempDir("ct-undo-"), "undo.json");
  writeFileSync(file, JSON.stringify({ entries: [{ command: "old", at: "t", windows: [] }] }));
  expect(new UndoHistory(file).latest()).toEqual({
    kind: EntryKind.Arrange,
    command: "old",
    at: "t",
    windows: [],
  });
});

test("the extension id is 32 letters from a to p, stable for a key", () => {
  expect(extensionId()).toMatch(/^[a-p]{32}$/);
  expect(extensionId()).toBe(extensionId());
  expect(extensionId("AAAA")).not.toBe(extensionId());
});
