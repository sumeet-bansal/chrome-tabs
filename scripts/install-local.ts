/**
 * Installs for the current user's Chrome: builds, registers the native host with Chrome, and
 * links the command into ~/.local/bin. Loading the extension is a manual step in Chrome.
 */
import { lstatSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { extensionId, hostManifest } from "../src/install";
import { COMMAND, HOST_BINARY, HOST_NAME } from "../src/names";

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");

const built = Bun.spawnSync(["bun", "run", join(root, "scripts/build.ts")], {
  stdout: "inherit",
  stderr: "inherit",
});
if (built.exitCode !== 0) process.exit(built.exitCode);

const hostsDir = join(homedir(), "Library/Application Support/Google/Chrome/NativeMessagingHosts");
mkdirSync(hostsDir, { recursive: true });
const hostFile = join(hostsDir, `${HOST_NAME}.json`);
writeFileSync(hostFile, `${JSON.stringify(hostManifest(join(dist, HOST_BINARY)), null, 2)}\n`);

const binDir = join(homedir(), ".local/bin");
mkdirSync(binDir, { recursive: true });
const link = join(binDir, COMMAND);
const existing = (() => {
  try {
    return lstatSync(link);
  } catch {
    return undefined;
  }
})();
if (existing && !existing.isSymbolicLink()) {
  console.error(`${link} exists and is not a link; remove it and run again`);
  process.exit(1);
}
if (existing) rmSync(link);
symlinkSync(join(dist, COMMAND), link);

console.log(`registered the native host: ${hostFile}
linked the command: ${link}

In Chrome, open chrome://extensions, turn on Developer mode, choose "Load unpacked" and select:
  ${join(dist, "extension")}
The extension's id will be ${extensionId()}. Then run: ${COMMAND} status`);
