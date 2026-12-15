/**
 * Every name the tool presents, derived from the package name so a rename is one edit in
 * package.json. Safe to import from the extension: no Node APIs here.
 */
import packageJson from "../package.json";

/** The command, package and repository name. */
export const COMMAND = packageJson.name;

export const VERSION = packageJson.version;

/** The extension's name on chrome://extensions. */
export const DISPLAY_NAME = COMMAND;

/** Native messaging host name: Chrome allows lowercase letters, digits, dots and underscores. */
export const HOST_NAME = `local.${COMMAND.replaceAll("-", "_")}`;

/** The compiled native messaging host Chrome starts. */
export const HOST_BINARY = `${COMMAND}-host`;

const ENV_PREFIX = COMMAND.toUpperCase().replaceAll("-", "_");

/** Moves the state directory (socket, undo history, logs); tests point it at a temp dir. */
export const HOME_ENV = `${ENV_PREFIX}_HOME`;

/** Moves the logs alone. */
export const LOGS_ENV = `${ENV_PREFIX}_LOGS`;

/** Milliseconds the command waits between change steps; tests use it to act mid-change. */
export const STEP_DELAY_ENV = `${ENV_PREFIX}_STEP_DELAY_MS`;
