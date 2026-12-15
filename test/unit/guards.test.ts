import { describe, expect, test } from "bun:test";

import {
  collapseRefusals,
  describeRefusal,
  groupRefusals,
  moveRefusals,
  Refusal,
} from "../../src/guards";

const plain = { id: 1, windowId: 10, pinned: false, active: false };

describe("groupRefusals", () => {
  test.each([
    ["a plain tab in the window", plain, 10, false, []],
    ["a pinned tab", { ...plain, pinned: true }, 10, false, [Refusal.Pinned]],
    ["a tab in another window", plain, 20, false, [Refusal.OtherWindow]],
    ["the active tab into an expanded group", { ...plain, active: true }, 10, false, []],
    [
      "the active tab into a collapsed group",
      { ...plain, active: true },
      10,
      true,
      [Refusal.CollapsesActive],
    ],
    ["a background tab into a collapsed group", plain, 10, true, []],
  ])("%s", (_name, tab, windowId, collapsed, expected) => {
    expect(groupRefusals([tab], windowId, collapsed).map((r) => r.refusal)).toEqual(expected);
  });
});

describe("moveRefusals", () => {
  test.each([
    ["a plain tab to another window", plain, 20, []],
    ["the active tab within its window", { ...plain, active: true }, 10, []],
    [
      "the active tab to another window",
      { ...plain, active: true },
      20,
      [Refusal.ActiveToOtherWindow],
    ],
    ["a pinned tab", { ...plain, pinned: true }, 10, [Refusal.Pinned]],
  ])("%s", (_name, tab, windowId, expected) => {
    expect(moveRefusals([tab], windowId).map((r) => r.refusal)).toEqual(expected);
  });
});

test("collapseRefusals names each active member", () => {
  const members = [plain, { ...plain, id: 2, active: true }];
  expect(collapseRefusals(members)).toEqual([{ refusal: Refusal.CollapsesActive, tabId: 2 }]);
});

test("every refusal has a message naming the tab", () => {
  for (const refusal of Object.values(Refusal)) {
    expect(describeRefusal({ refusal, tabId: 4242 })).toContain("4242");
  }
});
