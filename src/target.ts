/**
 * The desired state of a window: its tabs in order, each in a group or not, and each group's
 * title, color and collapsed state. Every change is planned as a target, carried out by
 * `converge`, and checked by `verifyTargets`, so planning, applying and undoing share one path.
 */
import { keyBy } from "es-toolkit";

import { collapseRefusals, Refusal, type Refused } from "./guards";
import { GroupColor, NO_GROUP, type Snapshot, type Tab, type Window } from "./protocol";

export type TargetGroup = {
  /** Names the group before Chrome has given it an id. */
  key: string;
  existingId: number | undefined;
  title: string;
  color: GroupColor;
  collapsed: boolean;
};

export type Slot = { tabId: number; groupKey: string | undefined };

export type WindowTarget = {
  windowId: number;
  slots: readonly Slot[];
  groups: readonly TargetGroup[];
};

export const existingKey = (groupId: number): string => `group:${groupId}`;
export const newKey = (title: string): string => `new:${title}`;

export function tabsById(snapshot: Snapshot): Record<number, Tab> {
  return keyBy(
    snapshot.windows.flatMap((window) => window.tabs),
    (tab) => tab.id,
  );
}

export function findWindow(snapshot: Snapshot, windowId: number): Window | undefined {
  return snapshot.windows.find((window) => window.id === windowId);
}

/** The window as it is now. */
export function currentTarget(window: Window): WindowTarget {
  return {
    windowId: window.id,
    slots: window.tabs.map((tab) => ({
      tabId: tab.id,
      groupKey: tab.groupId === NO_GROUP ? undefined : existingKey(tab.groupId),
    })),
    groups: window.groups.map((group) => ({
      key: existingKey(group.id),
      existingId: group.id,
      title: group.title,
      color: group.color,
      collapsed: group.collapsed,
    })),
  };
}

export const pinnedCount = (window: Window): number =>
  window.tabs.filter((tab) => tab.pinned).length;

export function withoutTabs(target: WindowTarget, tabIds: ReadonlySet<number>): WindowTarget {
  return { ...target, slots: target.slots.filter((slot) => !tabIds.has(slot.tabId)) };
}

export function insertSlots(
  target: WindowTarget,
  index: number,
  slots: readonly Slot[],
): WindowTarget {
  return {
    ...target,
    slots: [...target.slots.slice(0, index), ...slots, ...target.slots.slice(index)],
  };
}

/** The group whose run `index` falls strictly inside, so an insertion there would join it. */
export function runAt(slots: readonly Slot[], index: number): string | undefined {
  const before = slots[index - 1]?.groupKey;
  return before !== undefined && slots[index]?.groupKey === before ? before : undefined;
}

/** `index`, moved to the end of a group run it falls strictly inside. */
export function outsideRuns(slots: readonly Slot[], index: number): number {
  const run = runAt(slots, index);
  if (run === undefined) return index;
  const end = slots.findIndex((slot, i) => i >= index && slot.groupKey !== run);
  return end === -1 ? slots.length : end;
}

/** Adds the group, or replaces the one with its key. */
export function withGroup(target: WindowTarget, group: TargetGroup): WindowTarget {
  return {
    ...target,
    groups: [...target.groups.filter((existing) => existing.key !== group.key), group],
  };
}

/** Drops groups no slot refers to: Chrome removes a group when its last tab leaves. */
export function pruneGroups(target: WindowTarget): WindowTarget {
  const used = new Set(target.slots.map((slot) => slot.groupKey));
  return { ...target, groups: target.groups.filter((group) => used.has(group.key)) };
}

/** The first color no group in the window uses, so a new group stands out. */
export function unusedColor(groups: readonly { color: GroupColor }[]): GroupColor {
  const used = new Set(groups.map((group) => group.color));
  return Object.values(GroupColor).find((color) => !used.has(color)) ?? GroupColor.Grey;
}

/** Each group's slots must be one contiguous run, as Chrome keeps them. */
export function assertContiguous(target: WindowTarget): void {
  const finished = new Set<string>();
  target.slots.forEach((slot, i) => {
    const previous = target.slots[i - 1]?.groupKey;
    if (previous !== undefined && previous !== slot.groupKey) finished.add(previous);
    if (slot.groupKey !== undefined && finished.has(slot.groupKey)) {
      throw new Error(`planned group ${slot.groupKey} is split in window ${target.windowId}`);
    }
  });
}

/** What a target would change that the tool must never change. */
export function targetRefusals(target: WindowTarget, snapshot: Snapshot): Refused[] {
  assertContiguous(target);
  const tabs = tabsById(snapshot);
  const facts = target.slots.flatMap((slot) => {
    const tab = tabs[slot.tabId];
    return tab ? [{ slot, tab }] : [];
  });
  const firstUnpinned = facts.findIndex(({ tab }) => !tab.pinned);
  const misplacedPinned = facts.filter(
    ({ slot, tab }, i) =>
      tab.pinned && (slot.groupKey !== undefined || (firstUnpinned !== -1 && i > firstUnpinned)),
  );
  const collapsing = target.groups
    .filter((group) => group.collapsed)
    .flatMap((group) =>
      collapseRefusals(
        facts.filter(({ slot }) => slot.groupKey === group.key).map(({ tab }) => tab),
      ),
    );
  return [
    ...misplacedPinned.map(({ tab }) => ({ refusal: Refusal.Pinned, tabId: tab.id })),
    ...collapsing,
  ];
}

/** How the window differs from its target, as plain sentences. Closed tabs are not reported. */
export function verifyTargets(
  targets: readonly WindowTarget[],
  groupIds: ReadonlyMap<string, number>,
  snapshot: Snapshot,
): string[] {
  return targets.flatMap((target) => {
    const window = findWindow(snapshot, target.windowId);
    if (!window) return [`window ${target.windowId} closed`];
    const actual = keyBy(window.tabs, (tab) => tab.id);
    const everywhere = tabsById(snapshot);
    const present = target.slots.filter((slot) => actual[slot.tabId]);
    const elsewhere = target.slots
      .filter((slot) => !actual[slot.tabId] && everywhere[slot.tabId])
      .map((slot) => `tab ${slot.tabId} is not in window ${target.windowId}`);
    const wanted = present.map((slot) => slot.tabId);
    const got = window.tabs.map((tab) => tab.id).filter((id) => wanted.includes(id));
    const order =
      wanted.join() === got.join()
        ? []
        : [`window ${target.windowId} order is ${got.join(", ")}, wanted ${wanted.join(", ")}`];
    const membership = present.flatMap((slot) => {
      const groupId = actual[slot.tabId]?.groupId ?? NO_GROUP;
      const expected = slot.groupKey === undefined ? NO_GROUP : groupIds.get(slot.groupKey);
      return groupId === expected
        ? []
        : [`tab ${slot.tabId} is in group ${groupId}, wanted ${expected ?? slot.groupKey}`];
    });
    const props = target.groups.flatMap((group) => {
      const id = groupIds.get(group.key);
      const found = window.groups.find((candidate) => candidate.id === id);
      if (!found) {
        // Chrome removes an empty group; one that still has tabs must be readable.
        const hasTabs = window.tabs.some((tab) => id !== undefined && tab.groupId === id);
        return hasTabs ? [`group ${id} has tabs but could not be read`] : [];
      }
      const differs =
        found.title !== group.title ||
        found.color !== group.color ||
        found.collapsed !== group.collapsed;
      return differs
        ? [
            `group ${found.id} is "${found.title}" ${found.color}${found.collapsed ? " collapsed" : ""}, wanted "${group.title}" ${group.color}${group.collapsed ? " collapsed" : ""}`,
          ]
        : [];
    });
    return [...elsewhere, ...order, ...membership, ...props];
  });
}
