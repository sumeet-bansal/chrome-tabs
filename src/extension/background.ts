/**
 * The extension's service worker. It keeps one native messaging port open to the host, which
 * also keeps the worker alive, and answers the host's requests through the primitives.
 * Browser events wake a stopped worker, and waking reconnects.
 */
import { HOST_NAME, VERSION } from "../names";
import { NativeRequestSchema } from "../protocol";
import { describeError } from "../describe-error";
import { dispatch } from "./primitives";

const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 60_000;
/** A connection that lasted this long resets the retry delay. */
const HEALTHY_MS = 10_000;

let port: chrome.runtime.Port | undefined;
let retryMs = FIRST_RETRY_MS;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
/**
 * Requests run one at a time, in arrival order, so a request a command gave up on finishes
 * before the next command's first read.
 */
let queue: Promise<void> = Promise.resolve();

/** Posts a reply; a port that closed meanwhile has no one to answer. */
function reply(to: chrome.runtime.Port, message: object): void {
  try {
    to.postMessage(message);
  } catch (error) {
    console.warn("could not reply", describeError(error));
  }
}

/** Answers one request. Never rejects, so one failure cannot stall the queue. */
async function answer(from: chrome.runtime.Port, message: unknown): Promise<void> {
  const request = NativeRequestSchema.safeParse(message);
  if (!request.success) {
    console.warn("ignored a malformed request", request.error.message);
    return;
  }
  const { id, method, params } = request.data;
  try {
    reply(from, { id, result: await dispatch(method, params) });
  } catch (error) {
    reply(from, { id, error: { message: describeError(error) } });
  }
}

function connect(): void {
  retryTimer = undefined;
  if (port) return;
  const opened = chrome.runtime.connectNative(HOST_NAME);
  const openedAt = Date.now();
  port = opened;
  opened.onMessage.addListener((message) => {
    queue = queue.then(() => answer(opened, message));
  });
  opened.onDisconnect.addListener(() => {
    console.warn("host disconnected", chrome.runtime.lastError?.message ?? "");
    port = undefined;
    if (Date.now() - openedAt >= HEALTHY_MS) retryMs = FIRST_RETRY_MS;
    retryTimer = setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
  });
  opened.postMessage({ hello: { version: VERSION } });
}

/**
 * Reconnects unless a retry is already scheduled, so a host that keeps exiting (another profile
 * holds the socket) is retried on the backoff, not on every tab event.
 */
function wake(): void {
  if (retryTimer === undefined) connect();
}

// Chrome wakes a stopped worker for any event it has a listener for; waking reconnects.
chrome.runtime.onStartup.addListener(wake);
chrome.runtime.onInstalled.addListener(wake);
chrome.tabs.onCreated.addListener(wake);
chrome.tabs.onActivated.addListener(wake);
chrome.tabs.onUpdated.addListener(wake);
chrome.tabs.onRemoved.addListener(wake);
chrome.windows.onFocusChanged.addListener(wake);
chrome.tabGroups.onUpdated.addListener(wake);
connect();
