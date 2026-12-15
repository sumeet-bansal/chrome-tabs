import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Page } from "playwright-core";

import { VERSION } from "../../src/names";
import { GroupColor, HostStatusSchema } from "../../src/protocol";
import {
  arrangement,
  attention,
  Browser,
  EXTENSION_DIR,
  loadOrigins,
  Site,
  tabIdOf,
} from "./harness";
import { removeTempDirs, tempDir } from "../temp-dirs";

setDefaultTimeout(60_000);

const site = new Site();
afterAll(() => {
  site.stop();
  removeTempDirs();
});

let browser: Browser;
let pages: Page[];
const urls = [
  site.url("docs", 1),
  site.url("news", 2),
  site.url("docs", 3),
  site.url("shop", 4),
  site.url("news", 5),
  site.url("docs", 6),
];

beforeEach(async () => {
  browser = await Browser.launch();
  pages = await browser.open(urls);
});
afterEach(() => browser.close());

const ids = async (...indexes: number[]) => {
  const snapshot = await browser.snapshot();
  return indexes.map((i) => tabIdOf(snapshot, urls[i] ?? ""));
};

function writeLayout(layout: object): string {
  const file = join(tempDir("ct-layout-"), "layout.json");
  writeFileSync(file, JSON.stringify(layout));
  return file;
}

test("status reports both versions, and list reports every field", async () => {
  const status = await browser.cli(["status", "--json"]);
  expect(status.code).toBe(0);
  expect(HostStatusSchema.parse(JSON.parse(status.stdout))).toMatchObject({
    hostVersion: VERSION,
    extensionVersion: VERSION,
  });
  const snapshot = await browser.snapshot();
  expect(snapshot.windows).toHaveLength(1);
  const [first] = snapshot.windows[0]?.tabs ?? [];
  expect(Object.keys(first ?? {}).toSorted()).toEqual(
    [
      "active",
      "audible",
      "discarded",
      "groupId",
      "id",
      "index",
      "lastAccessed",
      "pinned",
      "title",
      "url",
      "windowId",
    ].toSorted(),
  );
  expect(snapshot.windows[0]?.tabs.map((tab) => tab.url)).toEqual(urls);
  expect(snapshot.windows[0]?.tabs.at(-1)?.active).toBe(true);
  const human = await browser.cli(["list"]);
  expect(human.stdout).toContain("Shop note 4");
  expect(human.stdout).toContain("(focused)");
});

test("group creates a titled, colored group without touching focus, the active tab or any page", async () => {
  const before = await browser.snapshot();
  const origins = await loadOrigins(pages);
  const loads = new Map(site.loads);
  const [docs1, docs3, docs6] = await ids(0, 2, 5);
  const grouped = await browser.cli([
    "group",
    String(docs6),
    String(docs1),
    String(docs3),
    "--title",
    "Reading",
    "--color",
    "purple",
  ]);
  expect(grouped.stderr).toBe("");
  expect(grouped.code).toBe(0);
  const after = await browser.snapshot();
  const window = after.windows[0];
  expect(
    window?.groups.map(({ title, color, collapsed }) => ({ title, color, collapsed })),
  ).toEqual([{ title: "Reading", color: GroupColor.Purple, collapsed: false }]);
  // The active tab, docs6, joins the group; the group forms where the first named tab was.
  expect(arrangement(after)[0]?.tabs).toEqual([
    `${docs1} in "Reading" purple`,
    `${docs3} in "Reading" purple`,
    `${docs6} in "Reading" purple`,
    ...(await ids(1, 3, 4)).map(String),
  ]);
  expect(attention(after)).toEqual(attention(before));
  expect(await loadOrigins(pages)).toEqual(origins);
  expect(site.loads).toEqual(loads);
});

test("undo restores exact order and grouping, one change at a time", async () => {
  const [docs1, news2, docs3, shop4, news5] = await ids(0, 1, 2, 3, 4);
  await browser.worker.evaluate(
    async (tabIds: [number, number]) => {
      const groupId: number = await chrome.tabs.group({ tabIds });
      await chrome.tabGroups.update(groupId, { title: "News", color: "red", collapsed: true });
    },
    [news2 ?? 0, news5 ?? 0] as [number, number],
  );
  const states = [arrangement(await browser.snapshot())];
  const steps = [
    ["group", String(docs1), String(docs3), "--title", "Docs"],
    ["move", String(shop4), "--index", "0"],
    [
      "edit-group",
      String((await browser.snapshot()).windows[0]?.groups[0]?.id),
      "--expanded",
      "--color",
      "cyan",
    ],
    ["move", String(news5), "--after", String(shop4)],
    ["ungroup", String(docs3)],
  ];
  for (const step of steps) {
    const result = await browser.cli(step);
    expect(`${step.join(" ")} -> ${result.code} ${result.stderr}`).toBe(`${step.join(" ")} -> 0 `);
    states.push(arrangement(await browser.snapshot()));
  }
  expect(new Set(states.map((state) => JSON.stringify(state))).size).toBe(states.length);
  for (let i = states.length - 1; i > 0; i--) {
    const undone = await browser.cli(["undo"]);
    expect(undone.code).toBe(0);
    expect(arrangement(await browser.snapshot())).toEqual(states[i - 1] ?? []);
  }
  const nothing = await browser.cli(["undo"]);
  expect(nothing.code).toBe(1);
  expect(nothing.stderr).toContain("nothing to undo");
});

test("apply --dry-run prints the plan and changes nothing", async () => {
  const before = arrangement(await browser.snapshot());
  const layout = writeLayout({ groups: [{ title: "Docs", color: "blue", urls: ["*/docs/*"] }] });
  const dry = await browser.cli(["apply", layout, "--dry-run"]);
  expect(dry.code).toBe(0);
  expect(dry.stdout).toContain('group "Docs" blue (new)');
  expect(dry.stdout).toContain("<- regrouped");
  expect(arrangement(await browser.snapshot())).toEqual(before);
  expect((await browser.cli(["undo"])).stderr).toContain("nothing to undo");
  const json = await browser.cli(["apply", layout, "--dry-run", "--json"]);
  expect(JSON.parse(json.stdout).kind).toBe("planned");
  expect(arrangement(await browser.snapshot())).toEqual(before);
});

test("apply arranges a window and reports unmatched groups", async () => {
  const before = await browser.snapshot();
  const layout = writeLayout({
    groups: [
      { title: "News", color: "red", urls: ["*/news/*"] },
      { title: "Docs", urls: ["*/docs/*"], collapsed: false },
      { title: "Nothing", urls: ["*/nowhere/*"] },
    ],
  });
  const applied = await browser.cli(["apply", layout]);
  expect(applied.code).toBe(0);
  expect(applied.stdout).toContain('no tab matched group "Nothing"');
  const [docs1, news2, docs3, shop4, news5, docs6] = await ids(0, 1, 2, 3, 4, 5);
  const color = (await browser.snapshot()).windows[0]?.groups.find(
    (g) => g.title === "Docs",
  )?.color;
  expect(arrangement(await browser.snapshot())[0]?.tabs).toEqual([
    `${news2} in "News" red`,
    `${news5} in "News" red`,
    `${docs1} in "Docs" ${color}`,
    `${docs3} in "Docs" ${color}`,
    `${docs6} in "Docs" ${color}`,
    `${shop4}`,
  ]);
  expect(attention(await browser.snapshot())).toEqual(attention(before));
  const again = await browser.cli(["apply", layout]);
  expect(again.stdout).toContain("already in place");
});

test("pinned tabs are refused for group and move, and nothing changes", async () => {
  const [docs1, news2] = await ids(0, 1);
  await browser.worker.evaluate((tabId) => chrome.tabs.update(tabId, { pinned: true }), docs1 ?? 0);
  const before = arrangement(await browser.snapshot());
  for (const args of [
    ["group", String(docs1), String(news2), "--title", "X"],
    ["move", String(docs1), "--index", "3"],
  ]) {
    const refused = await browser.cli(args);
    expect(refused.code).toBe(1);
    expect(refused.stdout).toContain(`tab ${docs1} is pinned`);
    expect(arrangement(await browser.snapshot())).toEqual(before);
  }
});

test("moving a window's active tab to another window is refused; a background tab moves", async () => {
  const otherWindow = await browser.worker.evaluate(
    async (url) => {
      const created = await chrome.windows.create({ url, focused: false });
      await chrome.tabs.create({ windowId: created?.id, url: `${url}?second`, active: false });
      return created?.id ?? 0;
    },
    site.url("shop", 9),
  );
  const deadline = Date.now() + 5000;
  while ((await browser.snapshot()).windows.find((w) => w.id === otherWindow)?.tabs.length !== 2) {
    if (Date.now() > deadline) throw new Error("the second window never filled");
    await Bun.sleep(50);
  }
  const before = await browser.snapshot();
  const [firstWindow, secondWindow] = before.windows;
  const activeThere = secondWindow?.tabs.find((tab) => tab.active);
  const backgroundThere = secondWindow?.tabs.find((tab) => !tab.active);
  const refused = await browser.cli([
    "move",
    String(activeThere?.id),
    "--index",
    "0",
    "--window",
    String(firstWindow?.id),
  ]);
  expect(refused.code).toBe(1);
  expect(refused.stdout).toContain("active tab of its window");
  expect(arrangement(await browser.snapshot())).toEqual(arrangement(before));
  const moved = await browser.cli([
    "move",
    String(backgroundThere?.id),
    "--index",
    "1",
    "--window",
    String(firstWindow?.id),
  ]);
  expect(moved.code).toBe(0);
  const after = await browser.snapshot();
  expect(after.windows[0]?.tabs[1]?.id).toBe(backgroundThere?.id ?? -1);
  expect(attention(after)).toEqual(attention(before));
  expect((await browser.cli(["undo"])).code).toBe(0);
  expect(arrangement(await browser.snapshot())).toEqual(arrangement(before));
});

describe("incognito", () => {
  test("the manifest keeps the extension out of incognito", () => {
    const manifest = JSON.parse(readFileSync(join(EXTENSION_DIR, "manifest.json"), "utf8"));
    expect(manifest.incognito).toBe("not_allowed");
  });

  test("an off-the-record window's tabs never appear", async () => {
    const { browserContextId } = await browser.browserCdp("Target.createBrowserContext", {});
    const secret = site.url("private", 1);
    await browser.browserCdp("Target.createTarget", {
      url: secret,
      browserContextId,
      newWindow: true,
      background: true,
    });
    const deadline = Date.now() + 5000;
    while (!site.loads.has("/private/1")) {
      if (Date.now() > deadline) throw new Error("the off-the-record page never loaded");
      await Bun.sleep(50);
    }
    const listed = await browser.cli(["list", "--json"]);
    expect(listed.stdout).not.toContain("/private/");
    expect(JSON.parse(listed.stdout).windows).toHaveLength(1);
  });
});
