/**
 * The extension's primitives over chrome.tabs, chrome.tabGroups and chrome.windows. Each checks
 * its refusals against live state right before calling Chrome, and passes over tabs that no
 * longer exist. Emptying a window by moving tabs (which would close it) needs its active tab to
 * leave, which `moveRefusals` already refuses. Only `focusTab` focuses a window.
 */
import * as z from "zod";

import {
  closeRefusals,
  collapseRefusals,
  describeRefusal,
  groupRefusals,
  moveRefusals,
  NEW_TAB_URL,
  openableUrl,
  reopenRefusals,
  type Refused,
} from "../guards";
import {
  GroupColor,
  Method,
  methods,
  NO_GROUP,
  type Group,
  type Params,
  type Result,
  type Snapshot,
  type Tab,
  type Window,
} from "../protocol";
import { VERSION } from "../names";

export class RefusedError extends Error {}

function refuse(refusals: readonly Refused[]): void {
  if (refusals.length > 0) throw new RefusedError(refusals.map(describeRefusal).join("; "));
}

const ColorSchema = z.enum(GroupColor);

function toColor(color: string): GroupColor {
  const parsed = ColorSchema.safeParse(color);
  if (!parsed.success) throw new Error(`Chrome reported an unknown group color "${color}"`);
  return parsed.data;
}

function toTab(tab: chrome.tabs.Tab): Tab | undefined {
  if (tab.id === undefined || tab.incognito) return undefined;
  return {
    id: tab.id,
    windowId: tab.windowId,
    index: tab.index,
    // A tab still loading its first page reports an empty url and the page in pendingUrl.
    url: tab.url || tab.pendingUrl || "",
    title: tab.title ?? "",
    pinned: tab.pinned,
    active: tab.active,
    audible: tab.audible ?? false,
    discarded: tab.discarded,
    groupId: tab.groupId,
    lastAccessed: tab.lastAccessed,
    openerTabId: tab.openerTabId,
  };
}

function toGroup(tabGroup: chrome.tabGroups.TabGroup): Group {
  return {
    id: tabGroup.id,
    windowId: tabGroup.windowId,
    title: tabGroup.title ?? "",
    color: toColor(tabGroup.color),
    collapsed: tabGroup.collapsed,
  };
}

/** The normal window the person used last, or null when Chrome cannot tell. */
async function lastFocusedWindowId(): Promise<number | null> {
  const window = await chrome.windows
    .getLastFocused({ windowTypes: ["normal"] })
    .catch(() => undefined);
  return window && !window.incognito && window.id !== undefined ? window.id : null;
}

export async function snapshot(): Promise<Snapshot> {
  const [windows, groups, lastFocused] = await Promise.all([
    chrome.windows.getAll({ populate: true, windowTypes: ["normal"] }),
    chrome.tabGroups.query({}),
    lastFocusedWindowId(),
  ]);
  const visible = windows.filter((window) => !window.incognito && window.id !== undefined);
  return {
    extensionVersion: VERSION,
    lastFocusedWindowId: visible.some((window) => window.id === lastFocused) ? lastFocused : null,
    windows: visible.map((window): Window => ({
      id: window.id ?? -1,
      focused: window.focused,
      tabs: (window.tabs ?? []).flatMap((tab) => toTab(tab) ?? []),
      groups: groups.filter((candidate) => candidate.windowId === window.id).map(toGroup),
    })),
  };
}

/** The open, non-incognito tabs among `tabIds`, and the ids that are not. */
async function liveTabs(tabIds: readonly number[]): Promise<{ tabs: Tab[]; skipped: number[] }> {
  const found = await Promise.all(
    tabIds.map((id) =>
      chrome.tabs.get(id).then(
        (tab) => toTab(tab),
        () => undefined,
      ),
    ),
  );
  const tabs = found.flatMap((tab) => tab ?? []);
  const open = new Set(tabs.map((tab) => tab.id));
  return { tabs, skipped: tabIds.filter((id) => !open.has(id)) };
}

async function normalWindow(windowId: number): Promise<chrome.windows.Window> {
  const window = await chrome.windows.get(windowId).catch(() => undefined);
  if (!window || window.incognito || window.type !== "normal") {
    throw new Error(`no open window ${windowId}`);
  }
  return window;
}

/** The group, or undefined when it no longer exists or is not in a normal window. */
async function liveGroup(groupId: number): Promise<chrome.tabGroups.TabGroup | undefined> {
  const found = await chrome.tabGroups.get(groupId).catch(() => undefined);
  if (!found) return undefined;
  const window = await normalWindow(found.windowId).catch(() => undefined);
  return window ? found : undefined;
}

const nonEmpty = (ids: readonly number[]): [number, ...number[]] | undefined => {
  const [first, ...rest] = ids;
  return first === undefined ? undefined : [first, ...rest];
};

export async function group(params: Params<Method.Group>): Promise<Result<Method.Group>> {
  const { tabs, skipped } = await liveTabs(params.tabIds);
  const ids = nonEmpty(tabs.map((tab) => tab.id));
  if ("groupId" in params) {
    const existing = await liveGroup(params.groupId);
    if (!existing) return { groupId: NO_GROUP, skipped, applied: false };
    refuse(groupRefusals(tabs, existing.windowId, existing.collapsed));
    if (ids) await chrome.tabs.group({ tabIds: ids, groupId: existing.id });
    return { groupId: existing.id, skipped, applied: ids !== undefined };
  }
  await normalWindow(params.windowId);
  refuse(groupRefusals(tabs, params.windowId, false));
  if (!ids) return { groupId: NO_GROUP, skipped, applied: false };
  const groupId = await chrome.tabs.group({
    tabIds: ids,
    createProperties: { windowId: params.windowId },
  });
  return { groupId, skipped, applied: true };
}

export async function ungroup(params: Params<Method.Ungroup>): Promise<Result<Method.Ungroup>> {
  const { tabs, skipped } = await liveTabs(params.tabIds);
  const ids = nonEmpty(tabs.filter((tab) => tab.groupId !== NO_GROUP).map((tab) => tab.id));
  if (ids) await chrome.tabs.ungroup(ids);
  return { skipped, applied: ids !== undefined };
}

export async function moveTabs(params: Params<Method.MoveTabs>): Promise<Result<Method.MoveTabs>> {
  await normalWindow(params.windowId);
  const { tabs: open, skipped } = await liveTabs(params.tabIds);
  const tabs = open.filter((tab) => params.from === undefined || tab.windowId === params.from);
  const elsewhere = open.filter((tab) => !tabs.includes(tab)).map((tab) => tab.id);
  refuse(moveRefusals(tabs, params.windowId));
  const ids = tabs.map((tab) => tab.id);
  if (ids.length > 0) {
    await chrome.tabs.move(ids, { windowId: params.windowId, index: params.index });
  }
  return { skipped, elsewhere, applied: ids.length > 0 };
}

export async function moveGroup(
  params: Params<Method.MoveGroup>,
): Promise<Result<Method.MoveGroup>> {
  const existing = await liveGroup(params.groupId);
  if (!existing) return { applied: false };
  await chrome.tabGroups.move(existing.id, { index: params.index });
  return { applied: true };
}

export async function updateGroup(
  params: Params<Method.UpdateGroup>,
): Promise<Result<Method.UpdateGroup>> {
  const existing = await liveGroup(params.groupId);
  if (!existing) return { applied: false };
  if (params.collapsed === true && !existing.collapsed) {
    const members = await chrome.tabs.query({ groupId: existing.id });
    refuse(collapseRefusals(members.flatMap((tab) => toTab(tab) ?? [])));
  }
  await chrome.tabGroups.update(existing.id, {
    title: params.title,
    color: params.color,
    collapsed: params.collapsed,
  });
  return { applied: true };
}

/** Opens one tab in an existing window. It loads in the background unless `active`. */
export async function openTab(params: Params<Method.OpenTab>): Promise<Result<Method.OpenTab>> {
  const checked = openableUrl(params.url);
  if ("refused" in checked) throw new RefusedError(checked.refused);
  await normalWindow(params.windowId);
  const created = await chrome.tabs.create({
    windowId: params.windowId,
    // Chrome opens the new-tab page for a tab created without a URL.
    url: checked.url === NEW_TAB_URL ? undefined : checked.url,
    index: params.index,
    active: params.active,
    pinned: params.pinned,
  });
  const tab = toTab(created);
  if (!tab) throw new Error("Chrome created a tab it does not report");
  return { tab };
}

/**
 * Closes tabs, returning each as it was just before, with its group, so undo can reopen it.
 * Closing a window's every tab closes the window. The refusals are checked against one read
 * taken right before closing, with no other wait between them.
 */
export async function closeTabs(
  params: Params<Method.CloseTabs>,
): Promise<Result<Method.CloseTabs>> {
  const [{ tabs, skipped }, lastFocused, groups] = await Promise.all([
    liveTabs(params.tabIds),
    lastFocusedWindowId(),
    chrome.tabGroups.query({}),
  ]);
  refuse([
    ...closeRefusals(tabs, lastFocused, params.activeTabs),
    ...(params.reopenable ? reopenRefusals(tabs) : []),
  ]);
  const ids = nonEmpty(tabs.map((tab) => tab.id));
  if (!ids) return { closed: [], skipped, applied: false };
  const closed = tabs.map((tab) => {
    const found = groups.find((candidate) => candidate.id === tab.groupId);
    const live = found ? toGroup(found) : undefined;
    return {
      id: tab.id,
      url: tab.url,
      title: tab.title,
      windowId: tab.windowId,
      index: tab.index,
      pinned: tab.pinned,
      group: live
        ? { id: live.id, title: live.title, color: live.color, collapsed: live.collapsed }
        : null,
    };
  });
  await chrome.tabs.remove(ids);
  return { closed, skipped, applied: true };
}

/** Activates the tab and raises its window: the one primitive that changes what is on screen. */
export async function focusTab(params: Params<Method.FocusTab>): Promise<Result<Method.FocusTab>> {
  const { tabs } = await liveTabs([params.tabId]);
  const [tab] = tabs;
  if (!tab) throw new Error(`tab ${params.tabId} is not open`);
  await normalWindow(tab.windowId);
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  return { windowId: tab.windowId };
}

/** Runs one request: parses its params for the method and calls the primitive. */
export async function dispatch(method: Method, params: unknown): Promise<object> {
  switch (method) {
    case Method.Snapshot:
      methods[method].params.parse(params);
      return snapshot();
    case Method.Group:
      return group(methods[method].params.parse(params));
    case Method.Ungroup:
      return ungroup(methods[method].params.parse(params));
    case Method.MoveTabs:
      return moveTabs(methods[method].params.parse(params));
    case Method.MoveGroup:
      return moveGroup(methods[method].params.parse(params));
    case Method.UpdateGroup:
      return updateGroup(methods[method].params.parse(params));
    case Method.OpenTab:
      return openTab(methods[method].params.parse(params));
    case Method.CloseTabs:
      return closeTabs(methods[method].params.parse(params));
    case Method.FocusTab:
      return focusTab(methods[method].params.parse(params));
  }
}
