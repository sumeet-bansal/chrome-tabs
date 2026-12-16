import { expect, test } from "bun:test";

import type { TabsApi } from "../../src/client";
import { runFocus, TabsOutcomeKind } from "../../src/cli/open-close";
import { snapshot, tab, window } from "./fixtures";

const unused = () => Promise.reject(new Error("not used by focus"));

test("focus reports a raised window as done when reading it back fails", async () => {
  let reads = 0;
  const api: TabsApi = {
    snapshot: () => {
      reads += 1;
      return reads === 1
        ? Promise.resolve(snapshot(window(1, [tab(1, { active: true }), tab(2)])))
        : Promise.reject(new Error("the host closed the connection"));
    },
    focusTab: () => Promise.resolve({ windowId: 1 }),
    group: unused,
    ungroup: unused,
    moveTabs: unused,
    moveGroup: unused,
    updateGroup: unused,
    openTab: unused,
    closeTabs: unused,
  };
  expect(await runFocus({ api }, 2)).toEqual({
    kind: TabsOutcomeKind.Focused,
    tabId: 2,
    windowId: 1,
    mismatches: [],
    unchecked: "the host closed the connection",
  });
});
