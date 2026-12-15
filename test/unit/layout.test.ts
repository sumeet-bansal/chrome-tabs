import { describe, expect, test } from "bun:test";

import { Refusal } from "../../src/guards";
import { LayoutSchema, matchesPattern, planApply } from "../../src/layout";
import { PlanError, SkipReason } from "../../src/plan";
import { GroupColor } from "../../src/protocol";
import { group, snapshot, tab, window } from "./fixtures";

describe("matchesPattern", () => {
  test.each([
    ["https://docs.example.test/a", "https://docs.example.test/*", true],
    ["https://docs.example.test/a", "*://docs.example.test/*", true],
    ["https://docs.example.test.evil/a", "https://docs.example.test/*", false],
    ["https://example.test/a?b=1", "https://example.test/a?b=1", true],
    ["https://example.test/aXb", "https://example.test/a.b", false],
    ["https://example.test/a", "https://example.test/", false],
    ["https://example.test/abcabd", "*abc*abd", true],
    ["https://example.test/ab", "*ab*ab", false],
    ["https://a.test/x", "*", true],
    ["https://a.test/x", "**", true],
  ])("%s against %s", (url, pattern, expected) => {
    expect(matchesPattern(url, pattern)).toBe(expected);
  });
});

const url = (host: string, id: number) => `https://${host}.example.test/${id}`;

const mixed = window(
  1,
  [
    tab(1, { pinned: true, url: url("mail", 1) }),
    tab(2, { url: url("news", 2) }),
    tab(3, { url: url("docs", 3), groupId: 7 }),
    tab(4, { url: url("other", 4), groupId: 7 }),
    tab(5, { url: url("docs", 5) }),
    tab(6, { url: url("news", 6) }),
    tab(7, { url: url("other", 7) }),
  ],
  [group(7, "Docs", { color: GroupColor.Cyan })],
);

const layout = (value: unknown) => LayoutSchema.parse(value);

test("a pattern of many wildcards against a long near-miss URL returns at once", () => {
  const started = performance.now();
  expect(matchesPattern(`https://${"a".repeat(5000)}`, `${"*a".repeat(30)}*b`)).toBe(false);
  expect(performance.now() - started).toBeLessThan(50);
});

describe("planApply", () => {
  test("puts layout groups first in order, then the rest in their current order", () => {
    const plan = planApply(
      snapshot(mixed),
      layout({
        groups: [
          { title: "News", color: "red", urls: [url("news", 0).replace("0", "*")] },
          { title: "Docs", urls: ["https://docs.example.test/*"] },
        ],
      }),
    );
    const target = plan.targets[0];
    expect(target?.slots.map((s) => [s.tabId, s.groupKey])).toEqual([
      [1, undefined],
      [2, "new:News"],
      [6, "new:News"],
      [3, "group:7"],
      [4, "group:7"],
      [5, "group:7"],
      [7, undefined],
    ]);
    expect(target?.groups.map((g) => [g.title, g.color, g.existingId])).toEqual([
      ["News", GroupColor.Red, undefined],
      ["Docs", GroupColor.Cyan, 7],
    ]);
    expect(plan.refusals).toEqual([]);
  });

  test("tab ids beat patterns, the first group to name a tab claims it, and empty groups are reported", () => {
    const plan = planApply(
      snapshot(mixed),
      layout({
        groups: [
          { title: "Mine", tabIds: [5] },
          { title: "All docs", urls: ["https://docs.example.test/*"] },
          { title: "Again", tabIds: [3, 5] },
        ],
      }),
    );
    expect(plan.targets[0]?.slots.map((s) => [s.tabId, s.groupKey])).toEqual([
      [1, undefined],
      [5, "new:Mine"],
      [3, "new:Again"],
      [2, undefined],
      [4, "group:7"],
      [6, undefined],
      [7, undefined],
    ]);
    expect(plan.emptyGroups).toEqual(["All docs"]);
  });

  test("never claims pinned tabs by pattern, and refuses them by id", () => {
    const byPattern = planApply(
      snapshot(mixed),
      layout({ groups: [{ title: "M", urls: ["*mail*"] }] }),
    );
    expect(byPattern.targets[0]?.slots[0]).toEqual({ tabId: 1, groupKey: undefined });
    expect(byPattern.targets[0]?.groups.some((g) => g.title === "M")).toBe(false);
    const byId = planApply(snapshot(mixed), layout({ groups: [{ title: "M", tabIds: [1] }] }));
    expect(byId.refusals).toEqual([{ refusal: Refusal.Pinned, tabId: 1 }]);
  });

  test("reports unknown ids and rejects ids in another window", () => {
    const two = snapshot(mixed, window(2, [tab(20)], [], false));
    expect(planApply(two, layout({ groups: [{ title: "X", tabIds: [2, 99] }] })).skipped).toEqual([
      { tabId: 99, reason: SkipReason.Closed },
    ]);
    expect(() => planApply(two, layout({ groups: [{ title: "X", tabIds: [20] }] }))).toThrow(
      PlanError,
    );
  });

  test("arranges the focused window, or the one the layout names", () => {
    const two = snapshot(window(1, [tab(1)], [], false), window(2, [tab(2)], [], true));
    const groups = [{ title: "X", urls: ["*"] }];
    expect(planApply(two, layout({ groups })).targets[0]?.windowId).toBe(2);
    expect(planApply(two, layout({ window: 1, groups })).targets[0]?.windowId).toBe(1);
    const unfocused = snapshot(window(1, [tab(1)], [], false), window(2, [tab(2)], [], false));
    expect(() => planApply(unfocused, layout({ groups }))).toThrow(PlanError);
  });

  test("a layout repeats no title", () => {
    expect(LayoutSchema.safeParse({ groups: [{ title: "A" }, { title: "A" }] }).success).toBe(
      false,
    );
  });
});
