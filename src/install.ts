/**
 * What an installation consists of: the extension's id and manifest, and the native host
 * manifest that lets Chrome start the host for that extension only.
 */
import { createHash } from "node:crypto";

import { EXTENSION_PUBLIC_KEY } from "./extension/public-key";
import { DISPLAY_NAME, HOST_NAME, VERSION } from "./names";

/** Chrome's id for an extension with this key: sha256 of the DER key, hex digits 0-f as a-p. */
export function extensionId(publicKey: string = EXTENSION_PUBLIC_KEY): string {
  const digest = createHash("sha256").update(Buffer.from(publicKey, "base64")).digest("hex");
  return digest
    .slice(0, 32)
    .replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
}

export const BACKGROUND_SCRIPT = "background.js";

export function extensionManifest() {
  return {
    manifest_version: 3,
    name: DISPLAY_NAME,
    version: VERSION,
    description: "Lets local programs read and arrange this browser's tabs and tab groups.",
    key: EXTENSION_PUBLIC_KEY,
    // Native messaging keeps the worker alive while the port is open from Chrome 105.
    minimum_chrome_version: "105",
    incognito: "not_allowed",
    permissions: ["tabs", "tabGroups", "nativeMessaging"],
    background: { service_worker: BACKGROUND_SCRIPT, type: "module" },
  };
}

export function hostManifest(hostBinaryPath: string) {
  return {
    name: HOST_NAME,
    description: `${DISPLAY_NAME} native host`,
    path: hostBinaryPath,
    type: "stdio",
    allowed_origins: [`chrome-extension://${extensionId()}/`],
  };
}
