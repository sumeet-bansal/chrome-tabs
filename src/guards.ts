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
}

export type Refused = { refusal: Refusal; tabId: number };

export type TabFacts = {
  id: number;
  windowId: number;
  pinned: boolean;
  active: boolean;
};

export function describeRefusal({ refusal, tabId }: Refused): string {
  switch (refusal) {
    case Refusal.Pinned:
      return `tab ${tabId} is pinned; pinned tabs are never grouped or moved`;
    case Refusal.ActiveToOtherWindow:
      return `tab ${tabId} is the active tab of its window; moving it to another window would change that window's active tab`;
    case Refusal.OtherWindow:
      return `tab ${tabId} is in a different window from the group; move it to that window first`;
    case Refusal.CollapsesActive:
      return `tab ${tabId} is the active tab of its window; collapsing its group would change the active tab`;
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
