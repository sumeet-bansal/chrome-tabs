import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { COMMAND, HOME_ENV } from "./names";

/**
 * The state directory shared by the host and the command: the socket, the undo history, the
 * change lock and the logs. Chrome passes its environment to the host, so the host and a
 * command run with the same HOME_ENV meet at the same socket.
 */
export function homeDir(): string {
  return process.env[HOME_ENV] || join(homedir(), "Library", "Application Support", COMMAND);
}

export const socketPath = (): string => join(homeDir(), "host.sock");
export const undoPath = (): string => join(homeDir(), "undo.json");
export const lockPath = (): string => join(homeDir(), "change.lock");
export const hostLockPath = (): string => join(homeDir(), "host.lock");
export const logsDir = (): string => join(homeDir(), "logs");

/** Creates the state directory readable by this user only, and refuses one another user owns. */
export function ensurePrivateHome(): string {
  const dir = homeDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) throw new Error(`${dir} is not a directory`);
  if (stat.uid !== process.getuid?.()) throw new Error(`${dir} belongs to another user`);
  if ((stat.mode & 0o077) !== 0) chmodSync(dir, 0o700);
  return dir;
}
