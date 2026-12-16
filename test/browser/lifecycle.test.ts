import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { VERSION } from "../../src/names";
import { Browser, runCli, Site, tabIdOf } from "./harness";
import { removeTempDirs, tempDir } from "../temp-dirs";

setDefaultTimeout(120_000);

const site = new Site();
afterAll(() => {
  site.stop();
  removeTempDirs();
});

test("with no browser connected, every command fails fast and plainly", async () => {
  const empty = tempDir("ct-home-");
  const stale = tempDir("ct-home-");
  writeFileSync(join(stale, "host.sock"), "");
  for (const home of [empty, stale]) {
    for (const args of [
      ["status"],
      ["list"],
      ["group", "1", "--title", "X"],
      ["open", "https://example.test/"],
      ["close", "1"],
      ["focus", "1"],
      ["undo"],
    ]) {
      const result = await runCli(home, args);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("Chrome is not connected");
      expect(result.ms).toBeLessThan(3000);
    }
    const json = await runCli(home, ["list", "--json"]);
    expect(JSON.parse(json.stdout).error).toContain("not connected");
  }
});

test("--dry-run outside apply and close, and --force outside close, are refused before anything connects", async () => {
  const home = tempDir("ct-home-");
  for (const args of [["group", "1", "--title", "X"], ["move", "1", "--index", "0"], ["undo"]]) {
    const result = await runCli(home, [...args, "--dry-run"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("--dry-run works with apply and close only");
  }
  for (const args of [["open", "https://example.test/"], ["focus", "1"], ["undo"]]) {
    const result = await runCli(home, [...args, "--force"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("--force works with close only");
  }
});

test("an extension or host from another build fails closed and says to reload", async () => {
  for (const [hostVersion, extensionVersion, named] of [
    [VERSION, "0.0.1", "extension 0.0.1"],
    ["0.0.2", VERSION, "host 0.0.2"],
    [VERSION, null, "has not connected yet"],
  ] as const) {
    const home = tempDir("ct-home-");
    const server = Bun.listen({
      unix: join(home, "host.sock"),
      socket: {
        data(socket, chunk) {
          const { id } = JSON.parse(new TextDecoder().decode(chunk).split("\n")[0] ?? "{}");
          const status = { hostVersion, extensionVersion, connectedAt: null };
          socket.write(`${JSON.stringify({ id, result: status })}\n`);
        },
      },
    });
    try {
      for (const args of [["status"], ["list"], ["open", "https://example.test/"]]) {
        const result = await runCli(home, args);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain(named);
      }
    } finally {
      server.stop(true);
    }
  }
});

test("the extension stays connected past the worker's idle timeout", async () => {
  const browser = await Browser.launch();
  try {
    await browser.open([site.url("docs", 1)]);
    // Chrome stops an idle extension worker after 30 seconds unless something keeps it alive.
    await Bun.sleep(40_000);
    expect((await browser.cli(["status"])).code).toBe(0);
    expect((await browser.cli(["list"])).code).toBe(0);
  } finally {
    await browser.close();
  }
});

test("after Chrome stops the worker, commands fail closed, then work once the browser wakes it", async () => {
  const browser = await Browser.launch();
  try {
    const [page] = await browser.open([site.url("docs", 1), site.url("docs", 2)]);
    if (!page) throw new Error("no page");
    const cdp = await browser.context.newCDPSession(page);
    await cdp.send("ServiceWorker.enable");
    await cdp.send("ServiceWorker.stopAllWorkers");
    const deadline = Date.now() + 10_000;
    for (;;) {
      const status = await browser.cli(["status"]);
      if (status.code !== 0) {
        expect(status.stderr).toContain("Chrome is not connected");
        break;
      }
      if (Date.now() > deadline) throw new Error("the host outlived the stopped worker");
      await Bun.sleep(100);
    }
    // Any tab event wakes the worker, which reconnects.
    const woke = await browser.context.newPage();
    await woke.goto(site.url("docs", 3));
    await browser.waitConnected();
    const snapshot = await browser.snapshot();
    const grouped = await browser.cli([
      "group",
      String(tabIdOf(snapshot, site.url("docs", 1))),
      "--title",
      "Awake",
    ]);
    expect(grouped.code).toBe(0);
  } finally {
    await browser.close();
  }
});
