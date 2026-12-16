/**
 * Pure planners: from a snapshot and a request to the targets that carry it out, the
 * refusals that block it, and the tabs passed over. A request that makes no sense against
 * the snapshot (an unknown group, tabs in different windows) throws `PlanError`.
 */
import { groupBy, uniq } from "es-toolkit";

import { moveRefusals, type Refused } from "./guards";
import { GroupColor, type Snapshot, type Tab, type Window } from "./protocol";
import {
  currentTarget,
  existingKey,
  findWindow,
  insertSlots,
  newKey,
  outsideRuns,
  pinnedCount,
  pruneGroups,
  runAt,
  tabsById,
  targetRefusals,
  unusedColor,
  withGroup,
  withoutTabs,
  type Slot,
  type TargetGroup,
  type WindowTarget,
} from "./target";

export class PlanError extends Error {}

export enum SkipReason {
  Closed = "closed",
  Navigated = "navigated",
  PinChanged = "pin-changed",
  WindowClosed = "window-closed",
  ActiveElsewhere = "active-elsewhere",
  /** Moved to another window by someone else while the change ran. */
  MovedAway = "moved-to-another-window",
}

export type Skip = { tabId: number; reason: SkipReason };

export type Plan = {
  targets: WindowTarget[];
  refusals: Refused[];
  skipped: Skip[];
  /** Titles of requested groups no open tab matched; nothing is created for them. */
  emptyGroups: string[];
};

export enum DestinationKind {
  Index = "index",
  After = "after",
  Group = "group",
}

export type Destination =
  | { kind: DestinationKind.Index; index: number }
  | { kind: DestinationKind.After; tabId: number }
  | { kind: DestinationKind.Group; title: string };

export type GroupChanges = { title?: string; color?: GroupColor; collapsed?: boolean };

/** The open tabs among `tabIds`, in window and tab order, and the closed ones. */
export function resolveTabs(
  snapshot: Snapshot,
  tabIds: readonly number[],
): { found: Tab[]; skipped: Skip[] } {
  const wanted = new Set(tabIds);
  const found = snapshot.windows.flatMap((window) =>
    window.tabs.filter((tab) => wanted.has(tab.id)),
  );
  const open = new Set(found.map((tab) => tab.id));
  const skipped = uniq(tabIds)
    .filter((id) => !open.has(id))
    .map((tabId) => ({ tabId, reason: SkipReason.Closed }));
  if (found.length === 0) throw new PlanError(`none of the tabs ${tabIds.join(", ")} are open`);
  return { found, skipped };
}

function onlyWindow(snapshot: Snapshot, tabs: readonly Tab[]): Window {
  const windowIds = uniq(tabs.map((tab) => tab.windowId));
  if (windowIds.length > 1) {
    throw new PlanError(`the tabs are in windows ${windowIds.join(", ")}; name one with --window`);
  }
  return windowOrThrow(snapshot, windowIds[0] ?? -1);
}

export function windowOrThrow(snapshot: Snapshot, windowId: number): Window {
  const window = findWindow(snapshot, windowId);
  if (!window) throw new PlanError(`no open window ${windowId}`);
  return window;
}

const ids = (tabs: readonly { id: number }[]): Set<number> => new Set(tabs.map((tab) => tab.id));

/** Where tabs leaving `target` would go back in: the count of staying slots before `index`. */
function indexAmongStaying(
  target: WindowTarget,
  index: number,
  leaving: ReadonlySet<number>,
): number {
  return target.slots.slice(0, index).filter((slot) => !leaving.has(slot.tabId)).length;
}

function lastIndexOf(slots: readonly Slot[], key: string): number {
  return slots.findLastIndex((slot) => slot.groupKey === key);
}

/** Places the tabs in the group titled `title` in their window, creating it if none exists. */
export function planGroup(
  snapshot: Snapshot,
  tabIds: readonly number[],
  title: string,
  color: GroupColor | undefined,
): Plan {
  const { found, skipped } = resolveTabs(snapshot, tabIds);
  const window = onlyWindow(snapshot, found);
  const existing = window.groups.find((group) => group.title === title);
  const key = existing ? existingKey(existing.id) : newKey(title);
  const movers = found.filter((tab) => existing === undefined || tab.groupId !== existing.id);
  const current = currentTarget(window);
  const base = withoutTabs(current, ids(movers));
  const firstMover = movers[0];
  const index =
    existing && lastIndexOf(base.slots, key) !== -1
      ? lastIndexOf(base.slots, key) + 1
      : outsideRuns(
          base.slots,
          Math.max(
            pinnedCount(window),
            firstMover ? indexAmongStaying(current, firstMover.index, ids(movers)) : 0,
          ),
        );
  const group: TargetGroup = {
    key,
    existingId: existing?.id,
    title,
    color: color ?? existing?.color ?? unusedColor(window.groups),
    collapsed: existing?.collapsed ?? false,
  };
  const slots = movers.map((tab) => ({ tabId: tab.id, groupKey: key }));
  const target = pruneGroups(withGroup(insertSlots(base, index, slots), group));
  return {
    targets: [target],
    refusals: targetRefusals(target, snapshot),
    skipped,
    emptyGroups: [],
  };
}

/** Takes the tabs out of their groups, placing them right after what remains of each group. */
export function planUngroup(snapshot: Snapshot, tabIds: readonly number[]): Plan {
  const { found, skipped } = resolveTabs(snapshot, tabIds);
  const leavingByWindow = groupBy(
    found.filter((tab) => tab.groupId !== -1),
    (tab) => tab.windowId,
  );
  const targets = Object.values(leavingByWindow).map((leaving) => {
    const window = windowOrThrow(snapshot, leaving[0]?.windowId ?? -1);
    const byGroup = Object.values(groupBy(leaving, (tab) => tab.groupId));
    return pruneGroups(
      byGroup.reduce((target, members) => {
        const key = existingKey(members[0]?.groupId ?? -1);
        const leavingIds = ids(members);
        const start = target.slots.findIndex((slot) => slot.groupKey === key);
        const base = withoutTabs(target, leavingIds);
        const end = lastIndexOf(base.slots, key);
        const index = end === -1 ? indexAmongStaying(target, start, leavingIds) : end + 1;
        const slots = members.map((tab) => ({ tabId: tab.id, groupKey: undefined }));
        return insertSlots(base, index, slots);
      }, currentTarget(window)),
    );
  });
  return {
    targets,
    refusals: targets.flatMap((target) => targetRefusals(target, snapshot)),
    skipped,
    emptyGroups: [],
  };
}

/**
 * Moves the tabs, in their current order, to the destination. They join a group only when they
 * land strictly inside its run, as a dragged tab does.
 */
export function planMove(
  snapshot: Snapshot,
  tabIds: readonly number[],
  destination: Destination,
  windowId: number | undefined,
): Plan {
  const { found, skipped } = resolveTabs(snapshot, tabIds);
  const moving = ids(found);
  const destWindow = destinationWindow(snapshot, found, destination, windowId);
  const base = withoutTabs(currentTarget(destWindow), moving);
  const pinned = pinnedCount(destWindow);
  const { index, key } = placement(destWindow, base, destination, moving);
  const placed = Math.max(pinned, index);
  const slots = found.map((tab) => ({
    tabId: tab.id,
    groupKey: placed === index ? key : undefined,
  }));
  const destTarget = pruneGroups(insertSlots(base, placed, slots));
  const sources = uniq(found.map((tab) => tab.windowId))
    .filter((id) => id !== destWindow.id)
    .map((id) => pruneGroups(withoutTabs(currentTarget(windowOrThrow(snapshot, id)), moving)));
  const targets = [...sources, destTarget];
  return {
    targets,
    refusals: [
      ...moveRefusals(found, destWindow.id),
      ...targets.flatMap((target) => targetRefusals(target, snapshot)),
    ],
    skipped,
    emptyGroups: [],
  };
}

function destinationWindow(
  snapshot: Snapshot,
  tabs: readonly Tab[],
  destination: Destination,
  windowId: number | undefined,
): Window {
  switch (destination.kind) {
    case DestinationKind.After: {
      const anchor = tabsById(snapshot)[destination.tabId];
      if (!anchor) throw new PlanError(`tab ${destination.tabId} is not open`);
      if (tabs.some((tab) => tab.id === anchor.id)) {
        throw new PlanError(`tab ${anchor.id} cannot be moved after itself`);
      }
      if (windowId !== undefined && windowId !== anchor.windowId) {
        throw new PlanError(`tab ${anchor.id} is in window ${anchor.windowId}, not ${windowId}`);
      }
      return windowOrThrow(snapshot, anchor.windowId);
    }
    case DestinationKind.Index:
    case DestinationKind.Group:
      return windowId === undefined
        ? onlyWindow(snapshot, tabs)
        : windowOrThrow(snapshot, windowId);
  }
}

function placement(
  window: Window,
  base: WindowTarget,
  destination: Destination,
  moving: ReadonlySet<number>,
): { index: number; key: string | undefined } {
  switch (destination.kind) {
    case DestinationKind.Index: {
      const index = Math.min(destination.index, base.slots.length);
      return { index, key: runAt(base.slots, index) };
    }
    case DestinationKind.After: {
      const index = base.slots.findIndex((slot) => slot.tabId === destination.tabId) + 1;
      return { index, key: runAt(base.slots, index) };
    }
    case DestinationKind.Group: {
      const group = window.groups.find((candidate) => candidate.title === destination.title);
      if (!group) {
        throw new PlanError(`window ${window.id} has no group titled "${destination.title}"`);
      }
      const key = existingKey(group.id);
      const end = lastIndexOf(base.slots, key);
      const start = window.tabs.findIndex((tab) => tab.groupId === group.id);
      const index = end === -1 ? indexAmongStaying(currentTarget(window), start, moving) : end + 1;
      return { index, key };
    }
  }
}

export function planEditGroup(snapshot: Snapshot, groupId: number, changes: GroupChanges): Plan {
  const window = snapshot.windows.find((candidate) =>
    candidate.groups.some((group) => group.id === groupId),
  );
  const group = window?.groups.find((candidate) => candidate.id === groupId);
  if (!window || !group) throw new PlanError(`no open group ${groupId}`);
  const target = withGroup(currentTarget(window), {
    key: existingKey(group.id),
    existingId: group.id,
    title: changes.title ?? group.title,
    color: changes.color ?? group.color,
    collapsed: changes.collapsed ?? group.collapsed,
  });
  return {
    targets: [target],
    refusals: targetRefusals(target, snapshot),
    skipped: [],
    emptyGroups: [],
  };
}

/**
 * Restores windows to how they were in `before`. Tabs that closed, navigated, changed pinning
 * or became active in another window are passed over; tabs opened since keep their groups and
 * go after the restored ones, or at the end of their group when that group is restored.
 */
export function planUndo(snapshot: Snapshot, before: readonly Window[]): Plan {
  const now = tabsById(snapshot);
  // A tab another window takes back is not a newcomer where it is now. Only windows still
  // open take tabs back.
  const restoredAnywhere = new Set(
    before
      .filter((old) => findWindow(snapshot, old.id))
      .flatMap((old) =>
        old.tabs
          .filter((tab) => undoSkipReason(tab, old.id, now) === undefined)
          .map((tab) => tab.id),
      ),
  );
  const windows = before.map((old) => {
    const current = findWindow(snapshot, old.id);
    if (!current) {
      return {
        target: undefined,
        skipped: old.tabs.map((tab) => ({ tabId: tab.id, reason: SkipReason.WindowClosed })),
      };
    }
    return undoWindow(old, current, now, restoredAnywhere);
  });
  const targets = windows.flatMap(({ target }) => (target ? [target] : []));
  const moving = targets.flatMap((target) =>
    target.slots.flatMap((slot) => {
      const tab = now[slot.tabId];
      return tab && tab.windowId !== target.windowId ? [{ tab, windowId: target.windowId }] : [];
    }),
  );
  return {
    targets,
    refusals: [
      ...moving.flatMap(({ tab, windowId }) => moveRefusals([tab], windowId)),
      ...targets.flatMap((target) => targetRefusals(target, snapshot)),
    ],
    skipped: windows.flatMap(({ skipped }) => skipped),
    emptyGroups: [],
  };
}

function undoSkipReason(
  tab: Tab,
  windowId: number,
  now: Record<number, Tab>,
): SkipReason | undefined {
  const live = now[tab.id];
  if (!live) return SkipReason.Closed;
  if (live.url !== tab.url) return SkipReason.Navigated;
  if (live.pinned !== tab.pinned) return SkipReason.PinChanged;
  if (live.windowId !== windowId && live.active) return SkipReason.ActiveElsewhere;
  return undefined;
}

function undoWindow(
  old: Window,
  current: Window,
  now: Record<number, Tab>,
  restoredAnywhere: ReadonlySet<number>,
): { target: WindowTarget; skipped: Skip[] } {
  const reasonFor = (tab: Tab) => undoSkipReason(tab, old.id, now);
  const skipped = old.tabs.flatMap((tab) => {
    const reason = reasonFor(tab);
    return reason ? [{ tabId: tab.id, reason }] : [];
  });
  const restorable = old.tabs.filter((tab) => !tab.pinned && reasonFor(tab) === undefined);
  const oldGroupIds = new Set(old.groups.map((group) => group.id));
  const keyOf = (tab: Tab): string | undefined =>
    tab.groupId === -1 ? undefined : existingKey(tab.groupId);
  const pinnedSlots = current.tabs
    .filter((tab) => tab.pinned)
    .map((tab) => ({ tabId: tab.id, groupKey: undefined }));
  const newcomers = current.tabs.filter((tab) => !tab.pinned && !restoredAnywhere.has(tab.id));
  const restoredKeys = new Set(restorable.map(keyOf));
  const joining = newcomers.filter(
    (tab) => oldGroupIds.has(tab.groupId) && restoredKeys.has(keyOf(tab)),
  );
  const restoredSlots = restorable.flatMap((tab, i) => {
    const key = keyOf(tab);
    const next = restorable[i + 1];
    const endsRun = key !== undefined && (next === undefined || keyOf(next) !== key);
    const tail = endsRun ? joining.filter((other) => keyOf(other) === key) : [];
    return [tab, ...tail].map((slotTab) => ({ tabId: slotTab.id, groupKey: key }));
  });
  const joiningIds = ids(joining);
  const rest = newcomers
    .filter((tab) => !joiningIds.has(tab.id))
    .map((tab) => ({ tabId: tab.id, groupKey: keyOf(tab) }));
  const slots = [...pinnedSlots, ...restoredSlots, ...rest];
  // Collapsing a group that will hold the window's active tab would make Chrome switch tabs.
  const holdsActive = (key: string) =>
    slots.some((slot) => slot.groupKey === key && now[slot.tabId]?.active);
  const groups: TargetGroup[] = [
    // A group none of whose original tabs come back keeps the properties it has now.
    ...old.groups.map((oldGroup) => {
      const group = restoredKeys.has(existingKey(oldGroup.id))
        ? oldGroup
        : (current.groups.find((candidate) => candidate.id === oldGroup.id) ?? oldGroup);
      return {
        key: existingKey(group.id),
        existingId: group.id,
        title: group.title,
        color: group.color,
        collapsed: group.collapsed && !holdsActive(existingKey(group.id)),
      };
    }),
    ...current.groups
      .filter((group) => !oldGroupIds.has(group.id))
      .map((group) => ({
        key: existingKey(group.id),
        existingId: group.id,
        title: group.title,
        color: group.color,
        collapsed: group.collapsed,
      })),
  ];
  const target = pruneGroups({ windowId: old.id, slots, groups });
  return { target, skipped };
}
