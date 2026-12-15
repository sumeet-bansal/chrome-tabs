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

async function answer(from: chrome.runtime.Port, message: unknown): Promise<void> {
  const request = NativeRequestSchema.safeParse(message);
  if (!request.success) {
    console.warn("ignored a malformed request", request.error.message);
    return;
  }
  const { id, method, params } = request.data;
  try {
    from.postMessage({ id, result: await dispatch(method, params) });
  } catch (error) {
    from.postMessage({ id, error: { message: describeError(error) } });
  }
}

function connect(): void {
  if (port) return;
  clearTimeout(retryTimer);
  retryTimer = undefined;
  const opened = chrome.runtime.connectNative(HOST_NAME);
  const openedAt = Date.now();
  port = opened;
  opened.onMessage.addListener((message) => void answer(opened, message));
  opened.onDisconnect.addListener(() => {
    console.warn("host disconnected", chrome.runtime.lastError?.message ?? "");
    port = undefined;
    if (Date.now() - openedAt >= HEALTHY_MS) retryMs = FIRST_RETRY_MS;
    retryTimer = setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
  });
  opened.postMessage({ hello: { version: VERSION } });
}

// Chrome wakes a stopped worker for any event it has a listener for; each one reconnects.
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.tabs.onCreated.addListener(connect);
chrome.tabs.onActivated.addListener(connect);
chrome.tabs.onUpdated.addListener(connect);
chrome.tabs.onRemoved.addListener(connect);
chrome.windows.onFocusChanged.addListener(connect);
chrome.tabGroups.onUpdated.addListener(connect);
connect();
