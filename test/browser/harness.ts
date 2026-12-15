/**
 * A headless Chromium with the built extension, a throwaway profile, and the native host
 * registered inside that profile, so nothing touches the real browser or its settings. Pages
 * come from a local server of invented content that counts every load.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { chromium, type BrowserContext, type Page, type Worker } from "playwright-core";
import * as z from "zod";

import { extensionId, hostManifest } from "../../src/install";
import { COMMAND, HOME_ENV, HOST_BINARY, HOST_NAME } from "../../src/names";
import { SnapshotSchema, type Snapshot } from "../../src/protocol";

const root = join(import.meta.dir, "../..");
const dist = join(root, "dist");
export const EXTENSION_DIR = join(dist, "extension");
export const CLI = join(dist, COMMAND);

const CdpReplySchema = z.object({
  result: z.record(z.string(), z.string()).optional(),
  error: z.object({ message: z.string() }).optional(),
});

export type CliResult = { code: number; stdout: string; stderr: string; ms: number };

export async function runCli(
  home: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<CliResult> {
  const started = performance.now();
  const proc = Bun.spawn([CLI, ...args], {
    env: { ...process.env, [HOME_ENV]: home, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr, ms: performance.now() - started };
}

/** A local site of invented pages: /<section>/<n>, titled "<Section> note <n>". */
export class Site {
  readonly loads = new Map<string, number>();
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor() {
    this.server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/favicon.ico") return new Response(null, { status: 404 });
        this.loads.set(path, (this.loads.get(path) ?? 0) + 1);
        const [, section = "misc", n = "0"] = path.split("/");
        const title = `${section.charAt(0).toUpperCase()}${section.slice(1)} note ${n}`;
        return new Response(`<!doctype html><title>${title}</title><p>${title}</p>`, {
          headers: { "content-type": "text/html" },
        });
      },
    });
  }

  url(section: string, n: number): string {
    return `http://127.0.0.1:${this.server.port}/${section}/${n}`;
  }

  stop(): void {
    void this.server.stop(true);
  }
}

export class Browser {
  private constructor(
    readonly context: BrowserContext,
    /** The extension's worker, for test setup only, such as pinning or a second window. */
    readonly worker: Worker,
    readonly home: string,
    private readonly profile: string,
  ) {}

  static async launch(): Promise<Browser> {
    const home = mkdtempSync(join(tmpdir(), "ct-home-"));
    const profile = mkdtempSync(join(tmpdir(), "ct-profile-"));
    const hostsDir = join(profile, "NativeMessagingHosts");
    mkdirSync(hostsDir);
    writeFileSync(
      join(hostsDir, `${HOST_NAME}.json`),
      JSON.stringify(hostManifest(join(dist, HOST_BINARY))),
    );
    const context = await chromium.launchPersistentContext(profile, {
      channel: "chromium",
      headless: true,
      env: { ...process.env, [HOME_ENV]: home },
      args: [
        `--disable-extensions-except=${EXTENSION_DIR}`,
        `--load-extension=${EXTENSION_DIR}`,
        // A browser-level DevTools endpoint on a free local port, for test setup Playwright's
        // page sessions may not do, such as opening an off-the-record window.
        "--remote-debugging-port=0",
      ],
    });
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    const browser = new Browser(context, worker, home, profile);
    const id = new URL(worker.url()).host;
    if (id !== extensionId()) throw new Error(`extension id ${id}, expected ${extensionId()}`);
    await browser.waitConnected();
    return browser;
  }

  cli(args: string[], env: Record<string, string> = {}): Promise<CliResult> {
    return runCli(this.home, args, env);
  }

  async waitConnected(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const status = await this.cli(["status"]);
      if (status.code === 0) return;
      if (Date.now() > deadline)
        throw new Error(`never connected: ${status.stderr}${status.stdout}`);
      await Bun.sleep(100);
    }
  }

  async snapshot(): Promise<Snapshot> {
    const listed = await this.cli(["list", "--json"]);
    if (listed.code !== 0) throw new Error(`list failed: ${listed.stderr}`);
    return SnapshotSchema.parse(JSON.parse(listed.stdout));
  }

  /** Opens pages in order in the first window; the last one ends up active. */
  async open(urls: readonly string[]): Promise<Page[]> {
    const pages: Page[] = [];
    const [blank] = this.context.pages();
    for (const [i, url] of urls.entries()) {
      const page =
        i === 0 && blank && blank.url() === "about:blank" ? blank : await this.context.newPage();
      await page.goto(url);
      pages.push(page);
    }
    return pages;
  }

  /** Sends one browser-level DevTools command and returns its result. */
  async browserCdp(method: string, params: object): Promise<Record<string, string>> {
    const [port, path] = readFileSync(join(this.profile, "DevToolsActivePort"), "utf8").split("\n");
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", reject, { once: true });
    });
    try {
      const reply = await new Promise<string>((resolve) => {
        socket.addEventListener("message", (event) => resolve(String(event.data)), { once: true });
        socket.send(JSON.stringify({ id: 1, method, params }));
      });
      const parsed = CdpReplySchema.parse(JSON.parse(reply));
      if (parsed.error) throw new Error(`${method}: ${parsed.error.message}`);
      return parsed.result ?? {};
    } finally {
      socket.close();
    }
  }

  async close(): Promise<void> {
    await this.context.close();
    rmSync(this.profile, { recursive: true, force: true });
    rmSync(this.home, { recursive: true, force: true });
  }
}

/** The windows' order and grouping, by tab id and group title, for exact comparisons. */
export function arrangement(snapshot: Snapshot) {
  return snapshot.windows.map((window) => ({
    window: window.id,
    tabs: window.tabs.map((tab) => {
      const group = window.groups.find((candidate) => candidate.id === tab.groupId);
      return group
        ? `${tab.id} in "${group.title}" ${group.color}${group.collapsed ? " collapsed" : ""}`
        : `${tab.id}`;
    }),
  }));
}

/** Who is active and focused: what no command may change. */
export function attention(snapshot: Snapshot) {
  return snapshot.windows.map((window) => ({
    window: window.id,
    focused: window.focused,
    active: window.tabs.find((tab) => tab.active)?.id,
  }));
}

export async function loadOrigins(pages: readonly Page[]): Promise<number[]> {
  return Promise.all(pages.map((page) => page.evaluate(() => performance.timeOrigin)));
}

export function tabIdOf(snapshot: Snapshot, url: string): number {
  const tab = snapshot.windows.flatMap((window) => window.tabs).find((t) => t.url === url);
  if (!tab) throw new Error(`no tab at ${url}`);
  return tab.id;
}
