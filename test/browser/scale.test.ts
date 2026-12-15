import { afterAll, afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { STEP_DELAY_ENV } from "../../src/names";
import { arrangement, attention, Browser, loadOrigins, Site, tabIdOf } from "./harness";
import { removeTempDirs, tempDir } from "../temp-dirs";

setDefaultTimeout(120_000);

const site = new Site();
afterAll(() => {
  site.stop();
  removeTempDirs();
});

let browser: Browser;
beforeEach(async () => {
  browser = await Browser.launch();
});
afterEach(() => browser.close());

const SECTIONS = ["code", "docs", "news", "shop", "misc"] as const;

function layoutFile(): string {
  const file = join(tempDir("ct-layout-"), "layout.json");
  writeFileSync(
    file,
    JSON.stringify({
      groups: [
        { title: "Code", color: "green", urls: ["*/code/*"] },
        { title: "Docs", color: "blue", urls: ["*/docs/*"] },
        { title: "News", color: "red", urls: ["*/news/*"] },
        { title: "Shop", color: "yellow", urls: ["*/shop/*"] },
      ],
    }),
  );
  return file;
}

test("apply arranges 75 tabs, keeping pinned tabs, focus, the active tab and every page", async () => {
  // A fixed interleaving, so every section is scattered across the window.
  const urls = Array.from({ length: 75 }, (_, i) => site.url(SECTIONS[(i * 7) % 5] ?? "misc", i));
  const pages = await browser.open(urls);
  const start = await browser.snapshot();
  const pinned = [tabIdOf(start, urls[3] ?? ""), tabIdOf(start, urls[10] ?? "")];
  await browser.worker.evaluate(
    (tabIds) => Promise.all(tabIds.map((id) => chrome.tabs.update(id, { pinned: true }))),
    pinned,
  );
  const before = await browser.snapshot();
  const origins = await loadOrigins(pages);
  const loads = new Map(site.loads);

  const applied = await browser.cli(["apply", layoutFile()]);
  console.log(`apply on ${urls.length} tabs took ${Math.round(applied.ms)} ms`);
  expect(applied.stderr).toBe("");
  expect(applied.code).toBe(0);

  const after = await browser.snapshot();
  const sectionOf = (url: string) => new URL(url).pathname.split("/")[1];
  const unpinned = (before.windows[0]?.tabs ?? []).filter((tab) => !tab.pinned);
  const expected = [
    ...pinned.map(String),
    ...(["code", "docs", "news", "shop"] as const).flatMap((section) => {
      const color = { code: "green", docs: "blue", news: "red", shop: "yellow" }[section];
      const title = section.charAt(0).toUpperCase() + section.slice(1);
      return unpinned
        .filter((tab) => sectionOf(tab.url) === section)
        .map((tab) => `${tab.id} in "${title}" ${color}`);
    }),
    ...unpinned.filter((tab) => sectionOf(tab.url) === "misc").map((tab) => `${tab.id}`),
  ];
  expect(arrangement(after)[0]?.tabs).toEqual(expected);
  expect(attention(after)).toEqual(attention(before));
  expect(await loadOrigins(pages)).toEqual(origins);
  expect(site.loads).toEqual(loads);

  const undone = await browser.cli(["undo"]);
  console.log(`undo on ${urls.length} tabs took ${Math.round(undone.ms)} ms`);
  expect(undone.code).toBe(0);
  expect(arrangement(await browser.snapshot())).toEqual(arrangement(before));
});

test("a tab closed mid-apply is skipped and reported, and the rest applies", async () => {
  const urls = Array.from({ length: 12 }, (_, i) => site.url(SECTIONS[i % 4] ?? "misc", i));
  const pages = await browser.open(urls);
  const start = await browser.snapshot();
  // The last Shop tab: Shop is the last group the layout builds.
  const doomedUrl = urls.findLast((url) => url.includes("/shop/")) ?? "";
  const doomed = tabIdOf(start, doomedUrl);

  const running = browser.cli(["apply", layoutFile()], { [STEP_DELAY_ENV]: "300" });
  const deadline = Date.now() + 10_000;
  while (
    (await browser.worker.evaluate(() => chrome.tabGroups.query({}), undefined)).length === 0
  ) {
    if (Date.now() > deadline) throw new Error("apply never created its first group");
    await Bun.sleep(20);
  }
  await pages[urls.indexOf(doomedUrl)]?.close();
  const applied = await running;

  expect(applied.code).toBe(0);
  expect(applied.stdout).toContain(`skipped tab ${doomed}: closed`);
  const after = await browser.snapshot();
  const titles = new Map(after.windows[0]?.groups.map((g) => [g.id, g.title]));
  for (const tab of after.windows[0]?.tabs ?? []) {
    const section = new URL(tab.url).pathname.split("/")[1] ?? "";
    expect(`${tab.id} ${titles.get(tab.groupId)}`).toBe(
      `${tab.id} ${section.charAt(0).toUpperCase()}${section.slice(1)}`,
    );
  }
  expect(after.windows[0]?.tabs.some((tab) => tab.id === doomed)).toBe(false);
});

test("a tab moved to another window mid-apply stays there and is reported", async () => {
  const urls = Array.from({ length: 12 }, (_, i) => site.url(SECTIONS[i % 5] ?? "misc", i));
  await browser.open(urls);
  const otherWindow = await browser.worker.evaluate(
    async (url: string) => (await chrome.windows.create({ url, focused: false }))?.id ?? 0,
    site.url("elsewhere", 1),
  );
  const start = await browser.snapshot();
  const wanderer = tabIdOf(start, urls.findLast((url) => url.includes("/misc/")) ?? "");

  const running = browser.cli(["apply", layoutFile()], { [STEP_DELAY_ENV]: "300" });
  const deadline = Date.now() + 10_000;
  while (
    (await browser.worker.evaluate(() => chrome.tabGroups.query({}), undefined)).length === 0
  ) {
    if (Date.now() > deadline) throw new Error("apply never created its first group");
    await Bun.sleep(20);
  }
  await browser.worker.evaluate(
    ([tabId, windowId]: [number, number]) => chrome.tabs.move(tabId, { windowId, index: -1 }),
    [wanderer, otherWindow] as [number, number],
  );
  const applied = await running;

  expect(applied.stderr).toBe("");
  expect(applied.code).toBe(0);
  expect(applied.stdout).toContain(`skipped tab ${wanderer}: moved-to-another-window`);
  const after = await browser.snapshot();
  expect(after.windows.find((w) => w.id === otherWindow)?.tabs.map((t) => t.id)).toContain(
    wanderer,
  );
});
