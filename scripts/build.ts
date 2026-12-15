/**
 * Builds dist/: the unpacked extension, and the command and host as standalone binaries so
 * Chrome can start the host without a PATH.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BACKGROUND_SCRIPT, extensionManifest } from "../src/install";
import { COMMAND, HOST_BINARY } from "../src/names";

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");
const extensionDir = join(dist, "extension");

rmSync(dist, { recursive: true, force: true });
mkdirSync(extensionDir, { recursive: true });

const bundled = await Bun.build({
  entrypoints: [join(root, "src/extension/background.ts")],
  target: "browser",
  format: "esm",
  minify: false,
});
if (!bundled.success) {
  console.error(bundled.logs.map((entry) => entry.message).join("\n"));
  process.exit(1);
}
const [output] = bundled.outputs;
if (!output) throw new Error("the extension bundle is empty");
writeFileSync(join(extensionDir, BACKGROUND_SCRIPT), await output.text());
writeFileSync(
  join(extensionDir, "manifest.json"),
  `${JSON.stringify(extensionManifest(), null, 2)}\n`,
);

for (const [entry, name] of [
  ["src/cli/main.ts", COMMAND],
  ["src/host/main.ts", HOST_BINARY],
] as const) {
  const compiled = Bun.spawnSync(
    ["bun", "build", "--compile", join(root, entry), "--outfile", join(dist, name)],
    // The compiler leaves temporary files in its working directory.
    { cwd: dist, stdout: "ignore", stderr: "inherit" },
  );
  if (compiled.exitCode !== 0) process.exit(compiled.exitCode);
}
// The compiler leaves a copy of the Bun runtime behind for each binary.
for (const leftover of readdirSync(dist).filter((name) => name.endsWith(".bun-build"))) {
  rmSync(join(dist, leftover), { force: true });
}
console.log(`built ${dist}`);
