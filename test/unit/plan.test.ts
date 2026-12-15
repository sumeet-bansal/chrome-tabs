import { describe, expect, test } from "bun:test";

import { Refusal } from "../../src/guards";
import {
  DestinationKind,
  PlanError,
  planEditGroup,
  planGroup,
  planMove,
  planUndo,
  planUngroup,
  SkipReason,
  type Plan,
} from "../../src/plan";
import { GroupColor } from "../../src/protocol";
import type { WindowTarget } from "../../src/target";
import { group, snapshot, tab, window } from "./fixtures";

/** A target as text: ungrouped tab ids, and bracketed runs titled by their group. */
function layoutOf(target: WindowTarget | undefined): string {
  if (!target) return "(none)";
  const titles = new Map(target.groups.map((g) => [g.key, g.title]));
  const parts: string[] = [];
  target.slots.forEach((slot, i) => {
    const previous = target.slots[i - 1]?.groupKey;
    const next = target.slots[i + 1]?.groupKey;
    const opens = slot.groupKey !== undefined && previous !== slot.groupKey;
    const closes = slot.groupKey !== undefined && next !== slot.groupKey;
    parts.push(
      `${opens ? `[${titles.get(slot.groupKey ?? "")}: ` : ""}${slot.tabId}${closes ? "]" : ""}`,
    );
  });
  return parts.join(" ");
}

const only = (plan: Plan): string => {
  expect(plan.targets).toHaveLength(1);
  return layoutOf(plan.targets[0]);
};

const refusalsOf = (plan: Plan) => plan.refusals.map((r) => [r.refusal, r.tabId]);

describe("planGroup", () => {
  const plainWindow = window(1, [
    tab(1, { pinned: true }),
    tab(2),
    tab(3, { active: true }),
    tab(4),
    tab(5),
  ]);

  test("creates the group where its first tab is, pulling the others next to it", () => {
    const plan = planGroup(snapshot(plainWindow), [3, 5], "Read", GroupColor.Green);
    expect(only(plan)).toBe("1 2 [Read: 3 5] 4");
    expect(plan.targets[0]?.groups).toEqual([
      {
        key: "new:Read",
        existingId: undefined,
        title: "Read",
        color: GroupColor.Green,
        collapsed: false,
      },
    ]);
    expect(plan.refusals).toEqual([]);
  });

  test("picks a color no group in the window uses when none is given", () => {
    const withGroups = window(
      1,
      [tab(1, { groupId: 7 }), tab(2)],
      [group(7, "Old", { color: GroupColor.Grey })],
    );
    const plan = planGroup(snapshot(withGroups), [2], "New", undefined);
    expect(plan.targets[0]?.groups.find((g) => g.title === "New")?.color).toBe(GroupColor.Blue);
  });

  test("adds to the existing group with the same title, at its end", () => {
    const withGroup = window(
      1,
      [tab(1), tab(2, { groupId: 7 }), tab(3, { groupId: 7 }), tab(4), tab(5)],
      [group(7, "Read", { color: GroupColor.Red })],
    );
    const plan = planGroup(snapshot(withGroup), [5, 1], "Read", undefined);
    expect(only(plan)).toBe("[Read: 2 3 1 5] 4");
    expect(plan.targets[0]?.groups.map((g) => [g.existingId, g.color])).toEqual([
      [7, GroupColor.Red],
    ]);
  });

  test("never lands a new group inside another group's run", () => {
    const withGroup = window(
      1,
      [tab(1, { groupId: 7 }), tab(2, { groupId: 7 }), tab(3)],
      [group(7, "A")],
    );
    const plan = planGroup(snapshot(withGroup), [2, 3], "B", undefined);
    expect(only(plan)).toBe("[A: 1] [B: 2 3]");
  });

  test("refuses pinned tabs", () => {
    expect(refusalsOf(planGroup(snapshot(plainWindow), [1, 2], "X", undefined))).toEqual([
      [Refusal.Pinned, 1],
    ]);
  });

  test("refuses joining a collapsed group with the active tab", () => {
    const collapsed = window(
      1,
      [tab(1, { groupId: 7 }), tab(2, { active: true })],
      [group(7, "Shut", { collapsed: true })],
    );
    expect(refusalsOf(planGroup(snapshot(collapsed), [2], "Shut", undefined))).toEqual([
      [Refusal.CollapsesActive, 2],
    ]);
  });

  test("rejects tabs from two windows", () => {
    const two = snapshot(window(1, [tab(1), tab(2)]), window(2, [tab(3), tab(4)], [], false));
    expect(() => planGroup(two, [1, 3], "X", undefined)).toThrow(PlanError);
  });

  test("passes over closed tabs and rejects a request with none open", () => {
    const plan = planGroup(snapshot(plainWindow), [2, 99], "X", undefined);
    expect(plan.skipped).toEqual([{ tabId: 99, reason: SkipReason.Closed }]);
    expect(() => planGroup(snapshot(plainWindow), [98, 99], "X", undefined)).toThrow(PlanError);
  });
});

describe("planUngroup", () => {
  test("places ungrouped tabs right after what remains of their group", () => {
    const withGroup = window(
      1,
      [tab(1, { groupId: 7 }), tab(2, { groupId: 7 }), tab(3, { groupId: 7 }), tab(4)],
      [group(7, "A")],
    );
    expect(only(planUngroup(snapshot(withGroup), [1, 2]))).toBe("[A: 3] 1 2 4");
  });

  test("ungrouping a whole group leaves its tabs where they are", () => {
    const withGroup = window(
      1,
      [tab(1), tab(2, { groupId: 7 }), tab(3, { groupId: 7 }), tab(4)],
      [group(7, "A")],
    );
    const plan = planUngroup(snapshot(withGroup), [2, 3]);
    expect(only(plan)).toBe("1 2 3 4");
    expect(plan.targets[0]?.groups).toEqual([]);
  });
});

describe("planMove", () => {
  const grouped = window(
    1,
    [
      tab(1, { pinned: true }),
      tab(2),
      tab(3, { groupId: 7 }),
      tab(4, { groupId: 7 }),
      tab(5),
      tab(6),
    ],
    [group(7, "A")],
  );
  const index = (i: number) => ({ kind: DestinationKind.Index, index: i }) as const;

  test.each([
    ["to the front, after pinned tabs", [6], index(0), "1 6 2 [A: 3 4] 5"],
    ["strictly inside a group joins it", [6], index(3), "1 2 [A: 3 6 4] 5"],
    ["at a group's edge stays out of it", [6], index(2), "1 2 6 [A: 3 4] 5"],
    [
      "a group member out of its group, index as its final position",
      [3],
      index(4),
      "1 2 [A: 4] 5 3 6",
    ],
    ["after a tab", [2], { kind: DestinationKind.After, tabId: 5 } as const, "1 [A: 3 4] 5 2 6"],
    [
      "to a group by title",
      [2, 6],
      { kind: DestinationKind.Group, title: "A" } as const,
      "1 [A: 3 4 2 6] 5",
    ],
  ])("%s", (_name, tabIds, destination, expected) => {
    expect(only(planMove(snapshot(grouped), tabIds, destination, undefined))).toBe(expected);
  });

  test("refuses pinned tabs, and a missing group or self anchor", () => {
    expect(refusalsOf(planMove(snapshot(grouped), [1], index(3), undefined))).toContainEqual([
      Refusal.Pinned,
      1,
    ]);
    const missing = { kind: DestinationKind.Group, title: "Nope" } as const;
    expect(() => planMove(snapshot(grouped), [2], missing, undefined)).toThrow(PlanError);
    const self = { kind: DestinationKind.After, tabId: 2 } as const;
    expect(() => planMove(snapshot(grouped), [2], self, undefined)).toThrow(PlanError);
  });

  test("moves between windows, and refuses the source window's active tab", () => {
    const two = snapshot(
      window(1, [tab(1), tab(2)]),
      window(2, [tab(3, { active: true }), tab(4)], [], false),
    );
    const plan = planMove(two, [4], index(1), 1);
    expect(plan.targets.map(layoutOf)).toEqual(["3", "1 4 2"]);
    expect(plan.refusals).toEqual([]);
    expect(refusalsOf(planMove(two, [3], index(0), 1))).toEqual([[Refusal.ActiveToOtherWindow, 3]]);
  });
});

describe("planEditGroup", () => {
  const withActive = window(
    1,
    [tab(1, { groupId: 7, active: true }), tab(2, { groupId: 8 })],
    [group(7, "A"), group(8, "B")],
  );

  test("changes only what it names", () => {
    const plan = planEditGroup(snapshot(withActive), 8, { title: "Renamed" });
    expect(plan.targets[0]?.groups.find((g) => g.existingId === 8)).toMatchObject({
      title: "Renamed",
      color: GroupColor.Blue,
      collapsed: false,
    });
  });

  test("refuses collapsing the group holding the active tab", () => {
    expect(refusalsOf(planEditGroup(snapshot(withActive), 7, { collapsed: true }))).toEqual([
      [Refusal.CollapsesActive, 1],
    ]);
    expect(planEditGroup(snapshot(withActive), 8, { collapsed: true }).refusals).toEqual([]);
  });

  test("rejects an unknown group", () => {
    expect(() => planEditGroup(snapshot(withActive), 99, {})).toThrow(PlanError);
  });
});

describe("planUndo", () => {
  const before = window(
    1,
    [tab(1, { pinned: true }), tab(2, { groupId: 7 }), tab(3, { groupId: 7 }), tab(4), tab(5)],
    [group(7, "A", { color: GroupColor.Pink, collapsed: true })],
  );

  test("restores order, membership and group properties, recreating a vanished group", () => {
    const after = window(1, [tab(1, { pinned: true }), tab(5), tab(2), tab(4), tab(3)]);
    const plan = planUndo(snapshot(after), [before]);
    expect(only(plan)).toBe("1 [A: 2 3] 4 5");
    expect(plan.targets[0]?.groups).toEqual([
      { key: "group:7", existingId: 7, title: "A", color: GroupColor.Pink, collapsed: true },
    ]);
  });

  test("passes over closed and navigated tabs, and keeps newcomers after the restored ones", () => {
    const after = window(1, [
      tab(1, { pinned: true }),
      tab(9),
      tab(2, { url: "https://example.test/elsewhere" }),
      tab(3),
      tab(4),
    ]);
    const plan = planUndo(snapshot(after), [before]);
    expect(only(plan)).toBe("1 [A: 3] 4 9 2");
    expect(plan.skipped).toEqual([
      { tabId: 2, reason: SkipReason.Navigated },
      { tabId: 5, reason: SkipReason.Closed },
    ]);
  });

  test("returns a tab to the window it came from, and only there", () => {
    const beforeMove = [
      window(1, [tab(1), tab(2)]),
      window(2, [tab(3, { active: true }), tab(4)], [], false),
    ];
    const after = snapshot(
      window(1, [tab(1), tab(4), tab(2)]),
      window(2, [tab(3, { active: true })], [], false),
    );
    const plan = planUndo(after, beforeMove);
    expect(plan.targets.map(layoutOf)).toEqual(["1 2", "3 4"]);
    expect(plan.refusals).toEqual([]);
  });

  test("collapses a group again once undo takes the active tab back out of it", () => {
    const after = window(
      1,
      [
        tab(1, { pinned: true }),
        tab(2, { groupId: 7 }),
        tab(3, { groupId: 7 }),
        tab(4, { groupId: 7, active: true }),
        tab(5),
      ],
      [group(7, "A", { color: GroupColor.Pink })],
    );
    const plan = planUndo(snapshot(after), [before]);
    expect(only(plan)).toBe("1 [A: 2 3] 4 5");
    expect(plan.targets[0]?.groups[0]?.collapsed).toBe(true);
    expect(plan.refusals).toEqual([]);
  });

  test("keeps a tab whose original window closed where it is", () => {
    const original = [
      window(1, [tab(1), tab(2)]),
      window(2, [tab(3, { active: true }), tab(4)], [], false),
    ];
    const plan = planUndo(snapshot(window(1, [tab(1), tab(4), tab(2)])), original);
    expect(plan.targets.map(layoutOf)).toEqual(["1 2 4"]);
  });

  test("leaves a group whose original tabs all navigated as it is now", () => {
    const after = window(
      1,
      [
        tab(1, { pinned: true }),
        tab(2, { groupId: 7, url: "https://example.test/new/2" }),
        tab(3, { groupId: 7, url: "https://example.test/new/3" }),
        tab(4),
        tab(5),
      ],
      [group(7, "Renamed", { color: GroupColor.Green })],
    );
    const restored = planUndo(snapshot(after), [before]).targets[0]?.groups[0];
    expect([restored?.title, restored?.color]).toEqual(["Renamed", GroupColor.Green]);
  });

  test("leaves a restored group expanded while it holds the active tab", () => {
    const after = window(1, [
      tab(1, { pinned: true }),
      tab(2, { active: true }),
      tab(3),
      tab(4),
      tab(5),
    ]);
    expect(planUndo(snapshot(after), [before]).targets[0]?.groups[0]?.collapsed).toBe(false);
  });
});
