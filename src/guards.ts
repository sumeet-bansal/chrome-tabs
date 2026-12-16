/**
 * The changes Chrome would carry out with a side effect the tool must never have. The planner
 * checks them against its snapshot for a clear error up front, and the extension checks them
 * again against live state right before each call.
 */

export enum Refusal {
  /** Chrome unpins a tab it groups, and keeps pinned tabs first. */
  Pinned = "pinned",
  /** Moving a window's active tab away makes Chrome activate another tab there. */
  ActiveToOtherWindow = "active-to-other-window",
  /** Chrome moves a tab into the group's window when grouping it: that is a move, not a group. */
  OtherWindow = "other-window",
  /** Chrome activates another tab when the active tab's group collapses. */
  CollapsesActive = "collapses-active",
  /** Closing the tab the person is looking at changes what they see; `--force` allows it. */
  ClosesActive = "closes-active",
  /** Undo could not open its URL again, so closing it could not be undone. */
  NotReopenable = "not-reopenable",
}

export type Refused = { refusal: Refusal; tabId: number };

export type TabFacts = {
  id: number;
  windowId: number;
  pinned: boolean;
  active: boolean;
};

/** The new-tab page, the one browser page `open` accepts. */
export const NEW_TAB_URL = "chrome://newtab/";

/**
 * The URL `open` would load, normalized, or a reason it refuses. Only web pages and the new-tab
 * page: browser pages, files, scripts and inline data are refused.
 */
export function openableUrl(url: string): { url: string } | { refused: string } {
  // Not URL.parse: the extension runs in Chrome from version 105, which lacks it.
  const parsed = (() => {
    try {
      return new URL(url);
    } catch {
      return undefined;
    }
  })();
  if (!parsed) return { refused: `"${url}" is not a URL` };
  if (parsed.protocol === "http:" || parsed.protocol === "https:") return { url: parsed.href };
  if (parsed.href === NEW_TAB_URL || parsed.href === "chrome://newtab") return { url: NEW_TAB_URL };
  return {
    refused: `refusing to open a ${parsed.protocol} URL; only http, https and ${NEW_TAB_URL} open`,
  };
}

export function describeRefusal({ refusal, tabId }: Refused): string {
  switch (refusal) {
    case Refusal.Pinned:
      return `tab ${tabId} is pinned; pinned tabs are never grouped, moved or closed`;
    case Refusal.ActiveToOtherWindow:
      return `tab ${tabId} is the active tab of its window; moving it to another window would change that window's active tab`;
    case Refusal.OtherWindow:
      return `tab ${tabId} is in a different window from the group; move it to that window first`;
    case Refusal.CollapsesActive:
      return `tab ${tabId} is the active tab of its window; collapsing its group would change the active tab`;
    case Refusal.ClosesActive:
      return `tab ${tabId} is the active tab of its window; closing it would change what that window shows (close --force closes it anyway)`;
    case Refusal.NotReopenable:
      return `tab ${tabId} shows a page undo could not open again; close it by hand`;
  }
}

const refused = (refusal: Refusal) => (tab: TabFacts) => ({ refusal, tabId: tab.id });

/** Adding tabs to a group in `windowId`, which is or will be collapsed when `collapsed`. */
export function groupRefusals(
  tabs: readonly TabFacts[],
  windowId: number,
  collapsed: boolean,
): Refused[] {
  return [
    ...tabs.filter((tab) => tab.pinned).map(refused(Refusal.Pinned)),
    ...tabs.filter((tab) => tab.windowId !== windowId).map(refused(Refusal.OtherWindow)),
    ...tabs.filter((tab) => collapsed && tab.active).map(refused(Refusal.CollapsesActive)),
  ];
}

export function moveRefusals(tabs: readonly TabFacts[], windowId: number): Refused[] {
  return [
    ...tabs.filter((tab) => tab.pinned).map(refused(Refusal.Pinned)),
    ...tabs
      .filter((tab) => tab.active && tab.windowId !== windowId)
      .map(refused(Refusal.ActiveToOtherWindow)),
  ];
}

/** Collapsing a group with these members. */
export function collapseRefusals(members: readonly TabFacts[]): Refused[] {
  return members.filter((tab) => tab.active).map(refused(Refusal.CollapsesActive));
}

/** Which active tabs a close refuses. */
export enum ActiveTabs {
  /** The tab on screen: the active tab of the window used last (`close`). */
  RefuseOnScreen = "refuse-on-screen",
  /** Every window's active tab, so no window's view changes (undo of `open`). */
  RefuseAll = "refuse-all",
  /** None (`close --force`). */
  Allow = "allow",
}

/**
 * Closing these tabs. `lastFocusedWindowId` is null when Chrome cannot tell which window the
 * person used last; every window's active tab then counts as the one on screen.
 */
export function closeRefusals(
  tabs: readonly TabFacts[],
  lastFocusedWindowId: number | null,
  activeTabs: ActiveTabs,
): Refused[] {
  const refusesActive = (tab: TabFacts): boolean => {
    switch (activeTabs) {
      case ActiveTabs.Allow:
        return false;
      case ActiveTabs.RefuseAll:
        return tab.active;
      case ActiveTabs.RefuseOnScreen:
        return tab.active && (lastFocusedWindowId === null || tab.windowId === lastFocusedWindowId);
    }
  };
  return [
    ...tabs.filter((tab) => tab.pinned).map(refused(Refusal.Pinned)),
    ...tabs.filter(refusesActive).map(refused(Refusal.ClosesActive)),
  ];
}

/** Closing these tabs where undo must be able to open each again. */
export function reopenRefusals(tabs: readonly { id: number; url: string }[]): Refused[] {
  return tabs
    .filter((tab) => "refused" in openableUrl(tab.url))
    .map((tab) => ({ refusal: Refusal.NotReopenable, tabId: tab.id }));
}
