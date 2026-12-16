import { afterAll, afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";

import { join } from "node:path";

import { HostClient, RemoteError } from "../../src/client";
import type { Snapshot } from "../../src/protocol";
import { arrangement, attention, Browser, Site, tabIdOf } from "./harness";
import { removeTempDirs } from "../temp-dirs";

setDefaultTimeout(60_000);

const site = new Site();
afterAll(() => {
  site.stop();
  removeTempDirs();
});

let browser: Browser;
const urls = [site.url("docs", 1), site.url("news", 2), site.url("docs", 3), site.url("shop", 4)];

beforeEach(async () => {
  browser = await Browser.launch();
  await browser.open(urls);
});
afterEach(() => browser.close());

const ids = async (...indexes: number[]) => {
  const snapshot = await browser.snapshot();
  return indexes.map((i) => tabIdOf(snapshot, urls[i] ?? ""));
};

const tabCount = (snapshot: Snapshot) =>
  snapshot.windows.reduce((sum, window) => sum + window.tabs.length, 0);

/** A second, unfocused window with two tabs; returns its id. */
async function secondWindow(): Promise<number> {
  const windowId = await browser.worker.evaluate(
    async (url) => {
      const created = await chrome.windows.create({ url, focused: false });
      await chrome.tabs.create({ windowId: created?.id, url: `${url}?second`, active: false });
      return created?.id ?? 0;
    },
    site.url("away", 1),
  );
  const deadline = Date.now() + 5000;
  while ((await browser.snapshot()).windows.find((w) => w.id === windowId)?.tabs.length !== 2) {
    if (Date.now() > deadline) throw new Error("the second window never filled");
    await Bun.sleep(50);
  }
  return windowId;
}

test("open loads in the background: the active tab and focus stay, and undo closes it", async () => {
  const before = await browser.snapshot();
  const [docs1, news2] = await ids(0, 1);
  const added = site.url("added", 1);
  const opened = await browser.cli(["open", added, "--after", String(docs1), "--json"]);
  expect(opened.stderr).toBe("");
  expect(opened.code).toBe(0);
  const [tab] = JSON.parse(opened.stdout).tabs;
  const after = await browser.snapshot();
  expect(after.windows[0]?.tabs.map((t) => t.id)).toEqual([
    docs1 ?? -1,
    tab.id,
    news2 ?? -1,
    ...(await ids(2, 3)),
  ]);
  expect(attention(after)).toEqual(attention(before));
  const deadline = Date.now() + 5000;
  while (!site.loads.has("/added/1")) {
    if (Date.now() > deadline) throw new Error("the opened page never loaded");
    await Bun.sleep(50);
  }
  const undone = await browser.cli(["undo"]);
  expect(undone.code).toBe(0);
  expect(arrangement(await browser.snapshot())).toEqual(arrangement(before));
  expect(attention(await browser.snapshot())).toEqual(attention(before));
});

test("open --group puts the new tabs in the titled group, and one undo removes them all", async () => {
  const before = await browser.snapshot();
  const opened = await browser.cli([
    "open",
    site.url("added", 1),
    site.url("added", 2),
    "--group",
    "New",
    "--color",
    "green",
    "--json",
  ]);
  expect(opened.code).toBe(0);
  const tabIds = JSON.parse(opened.stdout).tabs.map((t: { id: number }) => t.id);
  expect(arrangement(await browser.snapshot())[0]?.tabs.slice(-2)).toEqual(
    tabIds.map((id: number) => `${id} in "New" green`),
  );
  expect(attention(await browser.snapshot())).toEqual(attention(before));
  expect((await browser.cli(["undo"])).code).toBe(0);
  expect(arrangement(await browser.snapshot())).toEqual(arrangement(before));
});

test("open --active changes only its window's active tab, never which window is focused", async () => {
  const away = await secondWindow();
  const before = await browser.snapshot();
  const focusedBefore = before.windows.find((w) => w.focused)?.id;
  expect(focusedBefore).toBeDefined();
  expect(focusedBefore).not.toBe(away);
  const opened = await browser.cli([
    "open",
    site.url("added", 1),
    "--window",
    String(away),
    "--active",
    "--json",
  ]);
  expect(opened.stderr).toBe("");
  expect(opened.code).toBe(0);
  const [tab] = JSON.parse(opened.stdout).tabs;
  expect(tab.windowId).toBe(away);
  const after = await browser.snapshot();
  expect(attention(after)).toEqual(
    attention(before).map((entry) =>
      entry.window === away ? { ...entry, active: tab.id } : entry,
    ),
  );
});

test("open refuses browser pages, files, scripts and inline data, and opens nothing", async () => {
  const before = await browser.snapshot();
  for (const url of [
    "chrome://settings/",
    "file:///etc/hosts",
    "javascript:alert(1)",
    "data:text/html,hello",
    "not a url",
  ]) {
    const refused = await browser.cli(["open", site.url("refused", 1), url]);
    expect(`${url} -> ${refused.code}`).toBe(`${url} -> 1`);
    expect(refused.stderr).toContain(url === "not a url" ? "is not a URL" : "refusing to open");
  }
  expect(arrangement(await browser.snapshot())).toEqual(arrangement(before));
  expect(site.loads.has("/refused/1")).toBe(false);
  const newTab = await browser.cli(["open", "chrome://newtab/", "--json"]);
  expect(newTab.code).toBe(0);
  expect(tabCount(await browser.snapshot())).toBe(tabCount(before) + 1);
});

test("close refuses pinned tabs and the tab on screen, and --force closes the tab on screen", async () => {
  const [docs1, shop4] = await ids(0, 3);
  await browser.worker.evaluate((tabId) => chrome.tabs.update(tabId, { pinned: true }), docs1 ?? 0);
  const before = await browser.snapshot();
  expect(before.windows[0]?.tabs.find((t) => t.active)?.id).toBe(shop4 ?? -1);
  for (const [tabId, reason] of [
    [docs1, "is pinned"],
    [shop4, "is the active tab of its window"],
  ] as const) {
    const refused = await browser.cli(["close", String(tabId)]);
    expect(refused.code).toBe(1);
    expect(refused.stdout).toContain(`tab ${tabId} ${reason}`);
    expect(arrangement(await browser.snapshot())).toEqual(arrangement(before));
  }
  expect((await browser.cli(["undo"])).stderr).toContain("nothing to undo");
  const forced = await browser.cli(["close", String(shop4), "--force"]);
  expect(forced.code).toBe(0);
  expect(tabCount(await browser.snapshot())).toBe(tabCount(before) - 1);
});

test("close refuses every window's active tab without --force, in the command and the extension", async () => {
  const away = await secondWindow();
  const before = await browser.snapshot();
  expect(before.lastFocusedWindowId).not.toBe(away);
  const awayActive = before.windows.find((w) => w.id === away)?.tabs.find((t) => t.active);
  if (!awayActive) throw new Error("the second window has no active tab");
  const refused = await browser.cli(["close", String(awayActive.id)]);
  expect(refused.code).toBe(1);
  expect(refused.stdout).toContain(`tab ${awayActive.id} is the active tab of its window`);
  const client = await HostClient.connect(join(browser.home, "host.sock"), 5000);
  try {
    const error = await client
      .closeTabs({ tabIds: [awayActive.id], force: false, reopenable: true })
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    expect(String(error)).toContain("is the active tab of its window");
  } finally {
    client.close();
  }
  expect(arrangement(await browser.snapshot())).toEqual(arrangement(before));
  const forced = await browser.cli(["close", String(awayActive.id), "--force"]);
  expect(forced.code).toBe(0);
  expect(tabCount(await browser.snapshot())).toBe(tabCount(before) - 1);
});

test("close --dry-run lists the tabs and closes nothing", async () => {
  const [news2] = await ids(1);
  const before = arrangement(await browser.snapshot());
  const dry = await browser.cli(["close", String(news2), "--dry-run"]);
  expect(dry.code).toBe(0);
  expect(dry.stdout).toContain("News note 2");
  expect(arrangement(await browser.snapshot())).toEqual(before);
});

test("undo reopens closed tabs at their place and in their group, in the background", async () => {
  const [docs1, news2, docs3] = await ids(0, 1, 2);
  await browser.worker.evaluate(
    async (tabIds: [number, number]) => {
      const groupId: number = await chrome.tabs.group({ tabIds });
      await chrome.tabGroups.update(groupId, { title: "Docs", color: "purple" });
    },
    [docs1 ?? 0, docs3 ?? 0] as [number, number],
  );
  const before = await browser.snapshot();
  const shape = (snapshot: Snapshot) =>
    snapshot.windows[0]?.tabs.map((t) => {
      const group = snapshot.windows[0]?.groups.find((g) => g.id === t.groupId);
      return `${t.url} ${t.pinned ? "pinned" : ""} ${group ? `${group.title} ${group.color}` : ""}`;
    });
  const closed = await browser.cli(["close", String(docs3), String(news2)]);
  expect(closed.stderr).toBe("");
  expect(closed.code).toBe(0);
  expect(tabCount(await browser.snapshot())).toBe(tabCount(before) - 2);
  const undone = await browser.cli(["undo", "--json"]);
  expect(undone.stderr).toBe("");
  expect(undone.code).toBe(0);
  const after = await browser.snapshot();
  expect(shape(after)).toEqual(shape(before));
  expect(attention(after)).toEqual(attention(before));
  expect((await browser.cli(["undo"])).stderr).toContain("nothing to undo");
});

test("undo reopens tabs whose window closed in the window used last, recreating their group", async () => {
  const away = await secondWindow();
  const awayTabs = (await browser.snapshot()).windows.find((w) => w.id === away)?.tabs ?? [];
  const background = awayTabs.find((t) => !t.active);
  await browser.worker.evaluate(
    async ([tabId, windowId]) => {
      // Without a window, Chrome would move the tab into the current window to group it.
      const groupId: number = await chrome.tabs.group({
        tabIds: [tabId],
        createProperties: { windowId },
      });
      await chrome.tabGroups.update(groupId, { title: "Away", color: "orange" });
    },
    [background?.id ?? 0, away] as [number, number],
  );
  const closed = await browser.cli(["close", String(background?.id)]);
  expect(closed.code).toBe(0);
  await browser.worker.evaluate((windowId) => chrome.windows.remove(windowId), away);
  const before = await browser.snapshot();
  const undone = await browser.cli(["undo"]);
  expect(undone.stderr).toBe("");
  expect(undone.code).toBe(0);
  expect(undone.stdout).toContain(`window ${away} closed`);
  expect(undone.stdout).toContain('group "Away" was gone');
  const after = await browser.snapshot();
  expect(after.windows).toHaveLength(1);
  expect(arrangement(after)[0]?.tabs.at(-1)).toMatch(/ in "Away" orange$/);
  expect(after.windows[0]?.tabs.at(-1)?.url).toBe(background?.url ?? "");
  expect(attention(after)).toEqual(attention(before));
});

test("focus activates the tab and raises its window, and is not undoable", async () => {
  const away = await secondWindow();
  const background = (await browser.snapshot()).windows
    .find((w) => w.id === away)
    ?.tabs.find((t) => !t.active);
  const focused = await browser.cli(["focus", String(background?.id)]);
  expect(focused.stderr).toBe("");
  expect(focused.code).toBe(0);
  const after = await browser.snapshot();
  const window = after.windows.find((w) => w.id === away);
  expect(window?.focused).toBe(true);
  expect(after.lastFocusedWindowId).toBe(away);
  expect(window?.tabs.find((t) => t.active)?.id).toBe(background?.id ?? -1);
  expect((await browser.cli(["undo"])).stderr).toContain("nothing to undo");
});

test("open and close never see an off-the-record window", async () => {
  const { browserContextId } = await browser.browserCdp("Target.createBrowserContext", {});
  const { targetId } = await browser.browserCdp("Target.createTarget", {
    url: site.url("private", 1),
    browserContextId,
    newWindow: true,
    background: true,
  });
  const deadline = Date.now() + 5000;
  while (!site.loads.has("/private/1")) {
    if (Date.now() > deadline) throw new Error("the off-the-record page never loaded");
    await Bun.sleep(50);
  }
  const before = await browser.snapshot();
  expect(before.windows).toHaveLength(1);
  const opened = await browser.cli(["open", site.url("added", 1), "--json"]);
  expect(opened.code).toBe(0);
  expect(JSON.parse(opened.stdout).tabs[0].windowId).toBe(before.windows[0]?.id);
  const listed = await browser.cli(["list", "--json"]);
  expect(listed.stdout).not.toContain("/private/");
  expect(JSON.parse(listed.stdout).windows).toHaveLength(1);
  expect(targetId).toBeDefined();
});

test("the extension refuses a disallowed URL and an active tab even when the command is bypassed", async () => {
  const client = await HostClient.connect(join(browser.home, "host.sock"), 5000);
  try {
    const before = await browser.snapshot();
    const windowId = before.windows[0]?.id ?? -1;
    for (const url of ["chrome://settings/", "file:///etc/hosts", "javascript:alert(1)"]) {
      const error = await client.openTab({ windowId, url, active: false, pinned: false }).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(RemoteError);
      expect(String(error)).toContain("refusing to open");
    }
    const [shop4] = await ids(3);
    const refused = await client
      .closeTabs({ tabIds: [shop4 ?? -1], force: false, reopenable: true })
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    expect(String(refused)).toContain("is the active tab of its window");
    expect(arrangement(await browser.snapshot())).toEqual(arrangement(before));
  } finally {
    client.close();
  }
});

test("undo of open passes over a tab that navigated, and refuses another window's active tab", async () => {
  const away = await secondWindow();
  const first = await browser.cli(["open", site.url("added", 1), "--json"]);
  const [navigating] = JSON.parse(first.stdout).tabs;
  await browser.worker.evaluate(([tabId, url]) => chrome.tabs.update(tabId, { url }), [
    Number(navigating.id),
    site.url("elsewhere", 1),
  ] as [number, string]);
  const deadline = Date.now() + 5000;
  while (
    !(await browser.snapshot()).windows.some((w) =>
      w.tabs.some((t) => t.url.includes("/elsewhere/")),
    )
  ) {
    if (Date.now() > deadline) throw new Error("the tab never navigated");
    await Bun.sleep(50);
  }
  const passed = await browser.cli(["undo", "--json"]);
  expect(passed.code).toBe(0);
  expect(JSON.parse(passed.stdout).skipped).toEqual([
    { tabId: navigating.id, reason: "navigated" },
  ]);
  expect(tabIdOf(await browser.snapshot(), site.url("elsewhere", 1))).toBe(navigating.id);

  const shown = await browser.cli([
    "open",
    site.url("added", 2),
    "--window",
    String(away),
    "--active",
    "--json",
  ]);
  const [activeTab] = JSON.parse(shown.stdout).tabs;
  const before = await browser.snapshot();
  const refused = await browser.cli(["undo"]);
  expect(refused.code).toBe(1);
  expect(refused.stdout).toContain(`tab ${activeTab.id} is the active tab of its window`);
  expect(arrangement(await browser.snapshot())).toEqual(arrangement(before));
});

test("undo after reopening a closed tab still reaches the change before the close", async () => {
  const before = await browser.snapshot();
  const opened = await browser.cli(["open", site.url("added", 1), "--json"]);
  const [tab] = JSON.parse(opened.stdout).tabs;
  expect((await browser.cli(["close", String(tab.id)])).code).toBe(0);
  expect((await browser.cli(["undo"])).code).toBe(0);
  const reopenedId = tabIdOf(await browser.snapshot(), site.url("added", 1));
  expect(reopenedId).not.toBe(tab.id);
  const undone = await browser.cli(["undo", "--json"]);
  expect(undone.stderr).toBe("");
  expect(JSON.parse(undone.stdout).tabs.map((t: { id: number }) => t.id)).toEqual([reopenedId]);
  expect(arrangement(await browser.snapshot())).toEqual(arrangement(before));
});
