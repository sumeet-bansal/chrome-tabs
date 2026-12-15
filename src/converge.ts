/**
 * Carries out targets through the extension's primitives, then reads the windows back and
 * checks them. A pass that leaves differences runs again from a fresh read, which also absorbs
 * tabs that close while it runs. Only tabs the plan moves between windows are moved between
 * windows: one a person moves elsewhere during the change stays where it went.
 */
import { isEqual, keyBy, partition } from "es-toolkit";

import type { TabsApi } from "./client";
import { NO_GROUP, type Snapshot, type Window } from "./protocol";
import { findWindow, tabsById, verifyTargets, type Slot, type WindowTarget } from "./target";

const MAX_PASSES = 3;

export type ConvergeResult = {
  /** Chrome's id for each target group key. */
  groupIds: Map<string, number>;
  /** Tabs that closed before or while they were changed. */
  closed: number[];
  /** Tabs moved to another window by someone else during the change, and left there. */
  departed: number[];
  mismatches: string[];
  /** Whether any primitive changed anything. */
  changed: boolean;
};

/** Called between steps; tests use it to change the browser mid-run. */
export type Pace = () => Promise<void>;

type Run = {
  api: TabsApi;
  pace: Pace;
  closed: Set<number>;
  departed: Set<number>;
  /** The tabs the plan moves into each target window, read when the change starts. */
  incoming: Set<number> | undefined;
  groupIds: Map<string, number>;
  changes: number;
};

export async function converge(
  api: TabsApi,
  targets: readonly WindowTarget[],
  pace: Pace,
): Promise<ConvergeResult> {
  const run: Run = {
    api,
    pace,
    closed: new Set(),
    departed: new Set(),
    incoming: undefined,
    groupIds: new Map(),
    changes: 0,
  };
  let mismatches: string[] = [];
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    await convergePass(run, targets);
    const final = await api.snapshot();
    noteClosed(run, targets, final);
    mismatches = verifyTargets(liveTargets(run, targets), run.groupIds, final);
    if (mismatches.length === 0) break;
  }
  return {
    groupIds: run.groupIds,
    closed: [...run.closed],
    departed: [...run.departed],
    mismatches,
    changed: run.changes > 0,
  };
}

function noteClosed(run: Run, targets: readonly WindowTarget[], snapshot: Snapshot): void {
  const open = tabsById(snapshot);
  for (const slot of targets.flatMap((target) => target.slots)) {
    if (!open[slot.tabId]) run.closed.add(slot.tabId);
  }
}

function liveTargets(run: Run, targets: readonly WindowTarget[]): WindowTarget[] {
  return targets.map((target) => ({
    ...target,
    slots: target.slots.filter(
      (slot) => !run.closed.has(slot.tabId) && !run.departed.has(slot.tabId),
    ),
  }));
}

/**
 * Runs one primitive. It counts as a change unless every tab it named had closed or the group
 * it named was gone, in which case Chrome was not called.
 */
async function step<T extends { skipped?: number[]; gone?: boolean }>(
  run: Run,
  call: Promise<T>,
  tabCount = 1,
): Promise<T> {
  const result = await call;
  const skipped = result.skipped ?? [];
  for (const id of skipped) run.closed.add(id);
  if (!result.gone && skipped.length < tabCount) run.changes += 1;
  await run.pace();
  return result;
}

async function fresh(run: Run, targets: readonly WindowTarget[]): Promise<Snapshot> {
  const snapshot = await run.api.snapshot();
  noteClosed(run, targets, snapshot);
  return snapshot;
}

async function convergePass(run: Run, targets: readonly WindowTarget[]): Promise<void> {
  const start = await fresh(run, targets);
  const elsewhere = (target: WindowTarget) => {
    const here = new Set(findWindow(start, target.windowId)?.tabs.map((tab) => tab.id));
    return target.slots.map((slot) => slot.tabId).filter((id) => !here.has(id));
  };
  run.incoming ??= new Set(liveTargets(run, targets).flatMap(elsewhere));
  for (const target of liveTargets(run, targets)) {
    const window = findWindow(start, target.windowId);
    const [incoming, departed] = partition(
      elsewhere(target),
      (id) => run.incoming?.has(id) ?? false,
    );
    for (const id of departed) run.departed.add(id);
    if (window && incoming.length > 0) {
      await step(
        run,
        run.api.moveTabs({ tabIds: incoming, windowId: window.id, index: window.tabs.length }),
        incoming.length,
      );
    }
  }
  for (const target of liveTargets(run, targets)) {
    await ungroupStep(run, targets, target);
    await groupStep(run, targets, target);
    await orderStep(run, targets, target);
    await collapseStep(run, targets, target);
  }
}

async function windowNow(run: Run, targets: readonly WindowTarget[], windowId: number) {
  return findWindow(await fresh(run, targets), windowId);
}

function presentSlots(run: Run, target: WindowTarget, window: Window): Slot[] {
  const here = new Set(window.tabs.map((tab) => tab.id));
  return target.slots.filter((slot) => here.has(slot.tabId) && !run.closed.has(slot.tabId));
}

async function ungroupStep(run: Run, targets: readonly WindowTarget[], target: WindowTarget) {
  const window = await windowNow(run, targets, target.windowId);
  if (!window) return;
  const tabs = keyBy(window.tabs, (tab) => tab.id);
  const leaving = presentSlots(run, target, window)
    .filter((slot) => slot.groupKey === undefined && tabs[slot.tabId]?.groupId !== NO_GROUP)
    .map((slot) => slot.tabId);
  const [first, ...rest] = leaving;
  if (first !== undefined) {
    await step(run, run.api.ungroup({ tabIds: [first, ...rest] }), leaving.length);
  }
}

async function groupStep(run: Run, targets: readonly WindowTarget[], target: WindowTarget) {
  for (const group of target.groups) {
    const window = await windowNow(run, targets, target.windowId);
    if (!window) return;
    const tabs = keyBy(window.tabs, (tab) => tab.id);
    const members = presentSlots(run, target, window)
      .filter((slot) => slot.groupKey === group.key)
      .map((slot) => slot.tabId);
    const [first, ...rest] = members;
    if (first === undefined) continue;
    // A group an earlier pass created is reused, not created again.
    const knownId = run.groupIds.get(group.key) ?? group.existingId;
    const existing = window.groups.find((candidate) => candidate.id === knownId);
    const groupId = existing
      ? await joinGroup(
          run,
          existing,
          members.filter((id) => tabs[id]?.groupId !== existing.id),
          tabs,
        )
      : (
          await step(
            run,
            run.api.group({ tabIds: [first, ...rest], windowId: window.id }),
            members.length,
          )
        ).groupId;
    // Every member closed before Chrome could group them.
    if (groupId === NO_GROUP) continue;
    run.groupIds.set(group.key, groupId);
    const actual = existing ?? { title: undefined, color: undefined };
    if (actual.title !== group.title || actual.color !== group.color) {
      await step(run, run.api.updateGroup({ groupId, title: group.title, color: group.color }));
    }
  }
}

async function joinGroup(
  run: Run,
  group: { id: number; collapsed: boolean },
  joining: readonly number[],
  tabs: Record<number, { active: boolean }>,
): Promise<number> {
  const [first, ...rest] = joining;
  if (first === undefined) return group.id;
  // Adding the active tab to a collapsed group would make Chrome activate another tab.
  if (group.collapsed && joining.some((id) => tabs[id]?.active)) {
    await step(run, run.api.updateGroup({ groupId: group.id, collapsed: false }));
  }
  await step(run, run.api.group({ tabIds: [first, ...rest], groupId: group.id }), joining.length);
  return group.id;
}

/** Runs of slots: a group's members, or one ungrouped tab. */
function blocks(slots: readonly Slot[]): Slot[][] {
  return slots.reduce<Slot[][]>((runs, slot) => {
    const last = runs.at(-1);
    const joins = last && slot.groupKey !== undefined && last[0]?.groupKey === slot.groupKey;
    return joins ? [...runs.slice(0, -1), [...last, slot]] : [...runs, [slot]];
  }, []);
}

/** Moves `ids` (contiguous in `order`) so the first lands at `index`, as Chrome does. */
function moved(order: readonly number[], ids: readonly number[], index: number): number[] {
  const rest = order.filter((id) => !ids.includes(id));
  return [...rest.slice(0, index), ...ids, ...rest.slice(index)];
}

/**
 * Places blocks left to right. Everything before the position is already final, so every move
 * goes left, where Chrome's index is the final position.
 */
async function orderStep(run: Run, targets: readonly WindowTarget[], target: WindowTarget) {
  const window = await windowNow(run, targets, target.windowId);
  if (!window) return;
  const pinned = new Set(window.tabs.filter((tab) => tab.pinned).map((tab) => tab.id));
  const slots = presentSlots(run, target, window).filter((slot) => !pinned.has(slot.tabId));
  const groupOf = new Map(window.tabs.map((tab) => [tab.id, tab.groupId]));
  let order = window.tabs.map((tab) => tab.id);
  let position = pinned.size;
  for (const block of blocks(slots)) {
    const ids = block.map((slot) => slot.tabId);
    const key = block[0]?.groupKey;
    const groupId = key === undefined ? undefined : run.groupIds.get(key);
    if (!isEqual(order.slice(position, position + ids.length), ids)) {
      if (groupId !== undefined) {
        const members = order.filter((id) => groupOf.get(id) === groupId);
        if (order.indexOf(members[0] ?? -1) !== position) {
          await step(run, run.api.moveGroup({ groupId, index: position }));
          order = moved(order, members, position);
        }
        for (const [offset, id] of ids.entries()) {
          if (order[position + offset] !== id) {
            await step(
              run,
              run.api.moveTabs({ tabIds: [id], windowId: window.id, index: position + offset }),
            );
            order = moved(order, [id], position + offset);
          }
        }
      } else {
        const [id] = ids;
        if (id !== undefined) {
          await step(run, run.api.moveTabs({ tabIds: [id], windowId: window.id, index: position }));
          order = moved(order, [id], position);
        }
      }
    }
    position += ids.length;
  }
}

async function collapseStep(run: Run, targets: readonly WindowTarget[], target: WindowTarget) {
  const window = await windowNow(run, targets, target.windowId);
  if (!window) return;
  for (const group of target.groups) {
    const groupId = run.groupIds.get(group.key);
    const actual = window.groups.find((candidate) => candidate.id === groupId);
    if (groupId !== undefined && actual && actual.collapsed !== group.collapsed) {
      await step(run, run.api.updateGroup({ groupId, collapsed: group.collapsed }));
    }
  }
}
