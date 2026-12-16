import { describe, expect, test } from "bun:test";

import { ActiveTabs, closeRefusals, NEW_TAB_URL, openableUrl, Refusal } from "../../src/guards";
import { attentionChanges, planClose, planOpen, planReopen } from "../../src/open-close";
import { PlanError } from "../../src/plan";
import { GroupColor } from "../../src/protocol";
import { group, snapshot, tab, window } from "./fixtures";

describe("openableUrl", () => {
  test.each([
    ["https://example.test/a", { url: "https://example.test/a" }],
    ["http://example.test", { url: "http://example.test/" }],
    ["chrome://newtab", { url: NEW_TAB_URL }],
    [NEW_TAB_URL, { url: NEW_TAB_URL }],
  ])("opens %s", (url, expected) => {
    expect(openableUrl(url)).toEqual(expected);
  });

  test.each([
    "chrome://settings/",
    "chrome://newtab/x",
    "file:///etc/hosts",
    "javascript:alert(1)",
    "data:text/html,x",
    "about:blank",
    "not a url",
  ])("refuses %s", (url) => {
    expect("refused" in openableUrl(url)).toBe(true);
  });
});

describe("closeRefusals", () => {
  const plain = { id: 1, windowId: 10, pinned: false, active: false };
  const active = { ...plain, active: true };
  test.each([
    ["a background tab", plain, 10, ActiveTabs.RefuseOnScreen, []],
    ["a pinned tab", { ...plain, pinned: true }, 10, ActiveTabs.Allow, [Refusal.Pinned]],
    ["the tab on screen", active, 10, ActiveTabs.RefuseOnScreen, [Refusal.ClosesActive]],
    ["the tab on screen, forced", active, 10, ActiveTabs.Allow, []],
    ["the active tab of another window", active, 20, ActiveTabs.RefuseOnScreen, []],
    [
      "another window's active tab, for undo",
      active,
      20,
      ActiveTabs.RefuseAll,
      [Refusal.ClosesActive],
    ],
    [
      "an active tab, last window unknown",
      active,
      null,
      ActiveTabs.RefuseOnScreen,
      [Refusal.ClosesActive],
    ],
  ] as const)("%s", (_name, facts, lastFocused, activeTabs, expected) => {
    expect(closeRefusals([facts], lastFocused, activeTabs).map((r) => r.refusal)).toEqual([
      ...expected,
    ]);
  });
});

const two = () =>
  snapshot(
    window(1, [tab(1, { pinned: true }), tab(2), tab(3, { active: true })]),
    window(2, [tab(4, { active: true }), tab(5)], [], false),
  );

describe("planOpen", () => {
  test("defaults to the end of the window used last", () => {
    expect(planOpen(two(), {})).toEqual({ windowId: 1, index: 3 });
  });

  test("goes right after the anchor, in the anchor's window", () => {
    expect(planOpen(two(), { afterTabId: 4 })).toEqual({ windowId: 2, index: 1 });
  });

  test("never lands among pinned tabs", () => {
    expect(planOpen(two(), { index: 0 })).toEqual({ windowId: 1, index: 1 });
  });

  test("refuses an anchor in another window than the one named", () => {
    expect(() => planOpen(two(), { afterTabId: 4, windowId: 1 })).toThrow(PlanError);
  });

  test("asks for a window when several are open and none was used last", () => {
    const unknown = { ...two(), lastFocusedWindowId: null };
    expect(() => planOpen(unknown, {})).toThrow("name one with --window");
  });
});

test("planClose refuses a page undo could not open again", () => {
  const shown = snapshot(
    window(1, [tab(1, { url: "chrome://settings/" }), tab(2, { active: true })]),
  );
  expect(planClose(shown, [1], ActiveTabs.RefuseOnScreen).refusals.map((r) => r.refusal)).toEqual([
    Refusal.NotReopenable,
  ]);
});

describe("planReopen", () => {
  const record = (id: number, windowId: number, index: number) => ({
    id,
    url: `https://example.test/${id}`,
    title: "",
    windowId,
    index,
    pinned: false,
    group: { id: 9, title: "G", color: GroupColor.Red, collapsed: false },
  });

  test("reopens in tab order at the old positions", () => {
    const planned = planReopen(two(), [record(7, 1, 2), record(6, 1, 1)]);
    expect(planned.map((p) => [p.record.id, p.windowId, p.index, p.movedFromWindow])).toEqual([
      [6, 1, 1, false],
      [7, 1, 2, false],
    ]);
  });

  test("moves tabs whose window closed to the end of the window used last", () => {
    const [planned] = planReopen(two(), [record(6, 99, 4)]);
    expect([planned?.windowId, planned?.index, planned?.movedFromWindow]).toEqual([
      1,
      undefined,
      true,
    ]);
  });
});

describe("attentionChanges", () => {
  const before = snapshot(
    window(1, [tab(1, { active: true }), tab(2)], [group(5, "G")]),
    window(2, [tab(3, { active: true }), tab(4)], [], false),
  );

  test("reports a changed active tab and a changed focus", () => {
    const after = snapshot(
      window(1, [tab(1), tab(2, { active: true })], [], false),
      window(2, [tab(3, { active: true }), tab(4)], [], true),
    );
    expect(attentionChanges(before, after)).toEqual([
      "window 1 lost focus",
      "window 1 shows tab 2, wanted tab 1",
      "window 2 gained focus",
    ]);
  });

  test("accepts the active tab a change was meant to set", () => {
    const after = snapshot(
      window(1, [tab(1, { active: true }), tab(2)]),
      window(2, [tab(3), tab(4, { active: true })], [], false),
    );
    expect(attentionChanges(before, after, new Map([[2, 4]]))).toEqual([]);
    expect(attentionChanges(before, after, new Map([[2, "any"]]))).toEqual([]);
    expect(attentionChanges(before, after)).toEqual(["window 2 shows tab 4, wanted tab 3"]);
  });
});
