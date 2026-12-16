/**
 * Pure planners for the commands that open, close and focus tabs: where `open` puts new tabs,
 * which tabs `close` takes and refuses, where undo reopens closed tabs, and how a change left
 * the active tabs and the focused window.
 */
import { ActiveTabs, closeRefusals, reopenRefusals, type Refused } from "./guards";
import { PlanError, resolveTabs, windowOrThrow, type Skip } from "./plan";
import type { ClosedTab, Snapshot, Tab, Window } from "./protocol";
import { findWindow, pinnedCount, tabsById } from "./target";

export type OpenPlacement = { windowId?: number; index?: number; afterTabId?: number };

/** The window the person used last, or the only window; never a new one. */
export function defaultWindow(snapshot: Snapshot): Window {
  const last =
    snapshot.lastFocusedWindowId === null
      ? undefined
      : findWindow(snapshot, snapshot.lastFocusedWindowId);
  if (last) return last;
  const [only, ...others] = snapshot.windows;
  if (!only) throw new PlanError("no open Chrome window; open one first");
  if (others.length > 0) throw new PlanError("several windows are open; name one with --window");
  return only;
}

/**
 * Where `open` puts its first tab: after the anchor tab, at the index, or at the end of the
 * window, and never among the pinned tabs, where Chrome would not put an unpinned tab.
 */
export function planOpen(
  snapshot: Snapshot,
  placement: OpenPlacement,
): { windowId: number; index: number } {
  const { windowId, index, afterTabId } = placement;
  if (afterTabId !== undefined) {
    const anchor = tabsById(snapshot)[afterTabId];
    if (!anchor) throw new PlanError(`tab ${afterTabId} is not open`);
    if (windowId !== undefined && windowId !== anchor.windowId) {
      throw new PlanError(`tab ${anchor.id} is in window ${anchor.windowId}, not ${windowId}`);
    }
    const window = windowOrThrow(snapshot, anchor.windowId);
    return { windowId: window.id, index: Math.max(pinnedCount(window), anchor.index + 1) };
  }
  const window =
    windowId === undefined ? defaultWindow(snapshot) : windowOrThrow(snapshot, windowId);
  const wanted = Math.min(index ?? window.tabs.length, window.tabs.length);
  return { windowId: window.id, index: Math.max(pinnedCount(window), wanted) };
}

export type ClosePlan = { tabs: Tab[]; skipped: Skip[]; refusals: Refused[] };

/** The open tabs among `tabIds` and why any may not close. */
export function planClose(
  snapshot: Snapshot,
  tabIds: readonly number[],
  activeTabs: ActiveTabs,
): ClosePlan {
  const { found, skipped } = resolveTabs(snapshot, tabIds);
  return {
    tabs: found,
    skipped,
    refusals: [
      ...closeRefusals(found, snapshot.lastFocusedWindowId, activeTabs),
      ...reopenRefusals(found),
    ],
  };
}

/** Each tab as undo will need it, with its group's title, color and collapsed state. */
export function closedRecords(snapshot: Snapshot, tabs: readonly Tab[]): ClosedTab[] {
  return tabs.map((tab) => {
    const group = findWindow(snapshot, tab.windowId)?.groups.find((g) => g.id === tab.groupId);
    return {
      id: tab.id,
      url: tab.url,
      title: tab.title,
      windowId: tab.windowId,
      index: tab.index,
      pinned: tab.pinned,
      group: group
        ? { id: group.id, title: group.title, color: group.color, collapsed: group.collapsed }
        : null,
    };
  });
}

export type Reopening = {
  record: ClosedTab;
  windowId: number;
  /** Where to create the tab; undefined puts it after the window's last tab. */
  index: number | undefined;
  /** The tab's window closed, so it reopens in another one. */
  movedFromWindow: boolean;
};

/**
 * Where undo reopens closed tabs: in their window at their old index, in tab order so each
 * lands where it was, or at the end of the window the person used last when theirs closed.
 */
export function planReopen(snapshot: Snapshot, records: readonly ClosedTab[]): Reopening[] {
  const ordered = records.toSorted((a, b) => a.windowId - b.windowId || a.index - b.index);
  const fallback = (): Window => {
    try {
      return defaultWindow(snapshot);
    } catch (error) {
      if (!(error instanceof PlanError)) throw error;
      throw new PlanError(`the closed tabs' window is gone, and ${error.message}`);
    }
  };
  return ordered.map((record) => {
    const own = findWindow(snapshot, record.windowId);
    const window = own ?? fallback();
    return {
      record,
      windowId: window.id,
      index: own ? record.index : undefined,
      movedFromWindow: own === undefined,
    };
  });
}

/**
 * How the focused window and each window's active tab differ from `before`. `expectedActive`
 * names windows whose active tab the change was meant to set: to a tab id, or to any tab when
 * the change closed the active one.
 */
export function attentionChanges(
  before: Snapshot,
  after: Snapshot,
  expectedActive: ReadonlyMap<number, number | "any"> = new Map(),
): string[] {
  const open = tabsById(after);
  return before.windows.flatMap((old) => {
    const now = findWindow(after, old.id);
    if (!now) return [];
    const focus =
      old.focused === now.focused
        ? []
        : [`window ${old.id} ${now.focused ? "gained" : "lost"} focus`];
    const wasActive = old.tabs.find((tab) => tab.active)?.id;
    const isActive = now.tabs.find((tab) => tab.active)?.id;
    const expected = expectedActive.get(old.id);
    const wanted = expected ?? (wasActive !== undefined && open[wasActive] ? wasActive : "any");
    const active =
      wanted === "any" || wanted === isActive
        ? []
        : [`window ${old.id} shows tab ${isActive ?? "none"}, wanted tab ${wanted}`];
    return [...focus, ...active];
  });
}
