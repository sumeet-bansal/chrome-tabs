/**
 * The commands that open, close and focus tabs, and undo for `open` and `close`. Each reads
 * the windows first, records what undo needs before it changes anything, and reads them back
 * after to check the change and that nothing else on screen moved.
 */
import { uniqBy } from "es-toolkit";

import type { TabsApi } from "../client";
import { converge } from "../converge";
import { describeError } from "../describe-error";
import { describeRefusal, Refusal, type Refused } from "../guards";
import {
  attentionChanges,
  closedRecords,
  planClose,
  planOpen,
  planReopen,
  type OpenPlacement,
} from "../open-close";
import { PlanError, planGroup, SkipReason, type Skip } from "../plan";
import { NO_GROUP, type ClosedTab, type GroupColor, type Snapshot, type Tab } from "../protocol";
import { findWindow, tabsById } from "../target";
import { EntryKind, type UndoEntry, type UndoHistory } from "../undo";
import { OutcomeKind, PartialChangeError, type Outcome } from "./change";

export type TabsDeps = { api: TabsApi; history: UndoHistory; now: () => Date };

export enum TabsOutcomeKind {
  Opened = "opened",
  ClosePlanned = "close-planned",
  Closed = "closed",
  Reopened = "reopened",
  Focused = "focused",
}

export type OpenedTab = {
  id: number;
  url: string;
  windowId: number;
  index: number;
  groupId: number;
};
export type ReopenedTab = OpenedTab & { was: number };

export type TabsOutcome =
  | { kind: OutcomeKind.Refused; refusals: Refused[] }
  | { kind: TabsOutcomeKind.Opened; tabs: OpenedTab[]; mismatches: string[] }
  | { kind: TabsOutcomeKind.ClosePlanned; tabs: Tab[]; skipped: Skip[] }
  | { kind: TabsOutcomeKind.Closed; tabs: ClosedTab[]; skipped: Skip[]; mismatches: string[] }
  | { kind: TabsOutcomeKind.Reopened; tabs: ReopenedTab[]; notes: string[]; mismatches: string[] }
  | { kind: TabsOutcomeKind.Focused; tabId: number; windowId: number; mismatches: string[] };

export type OpenRequest = OpenPlacement & {
  urls: readonly string[];
  group?: { title: string; color: GroupColor | undefined };
  active: boolean;
};

const opened = (tab: Tab): OpenedTab => ({
  id: tab.id,
  url: tab.url,
  windowId: tab.windowId,
  index: tab.index,
  groupId: tab.groupId,
});

const at = (deps: TabsDeps) => deps.now().toISOString();

/**
 * Opens each URL in a new tab, in order, from the planned place. Only with `active` does the
 * new tab become its window's active tab; no window is ever raised.
 */
export async function runOpen(
  deps: TabsDeps,
  command: string,
  request: OpenRequest,
): Promise<TabsOutcome> {
  const before = await deps.api.snapshot();
  const place = planOpen(before, request);
  const entry = { kind: EntryKind.Open as const, command, at: at(deps), tabIds: [] as number[] };
  deps.history.push(entry);
  try {
    for (const [i, url] of request.urls.entries()) {
      const { tab } = await deps.api.openTab({
        windowId: place.windowId,
        url,
        index: place.index + i,
        active: request.active,
        pinned: false,
      });
      entry.tabIds.push(tab.id);
      deps.history.replaceLatest(entry);
    }
  } catch (error) {
    settleUnfinished(deps.history, entry.tabIds.length > 0);
    throw partial(error, entry.tabIds.length, "opened", "run undo to close them");
  }
  deps.history.trim();
  const mismatches: string[] = [];
  if (request.group) {
    const { title, color } = request.group;
    const snapshot = await deps.api.snapshot();
    const plan = planGroup(snapshot, entry.tabIds, title, color);
    if (plan.refusals.length > 0) {
      throw new PartialChangeError(
        `the tabs opened, but grouping them was refused: ${plan.refusals.map(describeRefusal).join("; ")}. Run undo to close them.`,
      );
    }
    const result = await converge(deps.api, plan.targets, new Set(), async () => {});
    mismatches.push(...result.mismatches);
  }
  const after = await deps.api.snapshot();
  const open = tabsById(after);
  const [first] = entry.tabIds;
  const expected = new Map<number, number>(
    request.active && first !== undefined ? [[place.windowId, first]] : [],
  );
  mismatches.push(
    ...entry.tabIds.flatMap((id) => {
      const tab = open[id];
      if (!tab) return [`tab ${id} closed right after opening`];
      return tab.windowId === place.windowId
        ? []
        : [`tab ${id} is in window ${tab.windowId}, wanted ${place.windowId}`];
    }),
    ...attentionChanges(before, after, expected),
  );
  return {
    kind: TabsOutcomeKind.Opened,
    tabs: entry.tabIds.flatMap((id) => {
      const tab = open[id];
      return tab ? [opened(tab)] : [];
    }),
    mismatches,
  };
}

/** Closes tabs, recording each with its place and group so undo can reopen it there. */
export async function runClose(
  deps: TabsDeps,
  command: string,
  tabIds: readonly number[],
  { force, dryRun }: { force: boolean; dryRun: boolean },
): Promise<TabsOutcome> {
  const before = await deps.api.snapshot();
  const plan = planClose(before, tabIds, force);
  if (plan.refusals.length > 0) {
    return {
      kind: OutcomeKind.Refused,
      refusals: uniqBy(plan.refusals, (r) => `${r.refusal}:${r.tabId}`),
    };
  }
  if (dryRun) return { kind: TabsOutcomeKind.ClosePlanned, tabs: plan.tabs, skipped: plan.skipped };
  const [first, ...rest] = plan.tabs.map((tab) => tab.id);
  if (first === undefined) throw new Error("unreachable: a close plan without tabs");
  // Recorded first, so tabs closed by a command that then fails can still be reopened.
  deps.history.push({
    kind: EntryKind.Close,
    command,
    at: at(deps),
    tabs: closedRecords(before, plan.tabs),
  });
  const result = await deps.api
    .closeTabs({ tabIds: [first, ...rest], force, reopenable: true })
    .catch(async (error: unknown) => {
      const closed = await keepClosedOnly(deps).catch(() => undefined);
      throw closed === undefined
        ? new PartialChangeError(
            `${describeError(error)}. Some tabs may have closed, and the undo history could not be checked.`,
          )
        : partial(error, closed, "closed", "run undo to reopen them");
    });
  // The extension's records were read right before closing, so they replace the snapshot's.
  if (result.closed.length > 0) {
    deps.history.replaceLatest({
      kind: EntryKind.Close,
      command,
      at: at(deps),
      tabs: result.closed,
    });
    deps.history.trim();
  } else {
    deps.history.drop();
  }
  const after = await deps.api.snapshot();
  const open = tabsById(after);
  const closedActive = new Map<number, "any">(
    plan.tabs.filter((tab) => tab.active).map((tab) => [tab.windowId, "any"]),
  );
  return {
    kind: TabsOutcomeKind.Closed,
    tabs: result.closed,
    skipped: [...plan.skipped, ...skippedClosed(result.skipped)],
    mismatches: [
      ...result.closed.filter((tab) => open[tab.id]).map((tab) => `tab ${tab.id} is still open`),
      ...attentionChanges(before, after, closedActive),
    ],
  };
}

/**
 * After a close failed partway, keeps in the newest entry only the tabs that did close, so undo
 * never opens a second copy of a tab that is still open.
 */
async function keepClosedOnly(deps: TabsDeps): Promise<number> {
  const entry = deps.history.latest();
  if (entry?.kind !== EntryKind.Close) return 0;
  const open = tabsById(await deps.api.snapshot());
  const gone = entry.tabs.filter((tab) => !open[tab.id]);
  if (gone.length === 0) deps.history.drop();
  else {
    deps.history.replaceLatest({ ...entry, tabs: gone });
    deps.history.trim();
  }
  return gone.length;
}

/** Activates the tab and raises its window. Not recorded: undo cannot put attention back. */
export async function runFocus(deps: Pick<TabsDeps, "api">, tabId: number): Promise<TabsOutcome> {
  const before = await deps.api.snapshot();
  if (!tabsById(before)[tabId]) throw new PlanError(`tab ${tabId} is not open`);
  const { windowId } = await deps.api.focusTab({ tabId });
  const after = await deps.api.snapshot();
  const window = findWindow(after, windowId);
  const tab = window?.tabs.find((candidate) => candidate.id === tabId);
  return {
    kind: TabsOutcomeKind.Focused,
    tabId,
    windowId,
    mismatches: [
      ...(tab?.active ? [] : [`tab ${tabId} is not the active tab of window ${windowId}`]),
      ...(window?.focused ? [] : [`window ${windowId} is not focused`]),
    ],
  };
}

/** Closes the tabs an `open` opened that are still open, with the same refusals as `close`. */
export async function undoOpen(
  deps: TabsDeps,
  entry: Extract<UndoEntry, { kind: EntryKind.Open }>,
): Promise<TabsOutcome> {
  const before = await deps.api.snapshot();
  const open = tabsById(before);
  const [first, ...rest] = entry.tabIds.filter((id) => open[id]);
  if (first === undefined) {
    deps.history.drop();
    return {
      kind: TabsOutcomeKind.Closed,
      tabs: [],
      skipped: skippedClosed(entry.tabIds),
      mismatches: [],
    };
  }
  const plan = planClose(before, [first, ...rest], false);
  const refusals = plan.refusals.filter((r) => r.refusal !== Refusal.NotReopenable);
  if (refusals.length > 0) return { kind: OutcomeKind.Refused, refusals };
  const result = await deps.api.closeTabs({
    tabIds: [first, ...rest],
    force: false,
    reopenable: false,
  });
  const after = await deps.api.snapshot();
  const stillOpen = tabsById(after);
  const mismatches = [
    ...result.closed.filter((tab) => stillOpen[tab.id]).map((tab) => `tab ${tab.id} is still open`),
    ...attentionChanges(before, after),
  ];
  if (mismatches.length === 0) deps.history.drop();
  return {
    kind: TabsOutcomeKind.Closed,
    tabs: result.closed,
    skipped: skippedClosed(entry.tabIds.filter((id) => !open[id])),
    mismatches,
  };
}

const skippedClosed = (ids: readonly number[]): Skip[] =>
  ids.map((tabId) => ({ tabId, reason: SkipReason.Closed }));

/**
 * Reopens closed tabs in the background where they were: same window and position, pinned as
 * they were, in their group, or in a group recreated by title and color. Pages load fresh, so
 * back and forward history and form input are gone. Each reopened tab leaves the entry at once,
 * so running undo again after a failure finishes the rest without opening any twice.
 */
export async function undoClose(
  deps: TabsDeps,
  entry: Extract<UndoEntry, { kind: EntryKind.Close }>,
): Promise<TabsOutcome> {
  const before = await deps.api.snapshot();
  const reopenings = planReopen(before, entry.tabs);
  const notes: string[] = [];
  const reopened: { tab: Tab; record: ClosedTab; groupTitle: string | null }[] = [];
  /** The live group each closed group's tabs go back into, by window and old group id. */
  const groupFor = new Map<string, number>();
  let remaining = [...entry.tabs];
  for (const { record, windowId, index, movedFromWindow } of reopenings) {
    try {
      const { tab } = await deps.api.openTab({
        windowId,
        url: record.url,
        index,
        active: false,
        pinned: record.pinned,
      });
      remaining = remaining.filter((other) => other !== record);
      if (remaining.length > 0) deps.history.replaceLatest({ ...entry, tabs: remaining });
      else deps.history.drop();
      if (movedFromWindow) {
        notes.push(
          `tab ${record.id} reopened in window ${windowId}: window ${record.windowId} closed`,
        );
      }
      const groupTitle = await rejoin(deps.api, tab, record, windowId, groupFor, notes);
      reopened.push({ tab, record, groupTitle });
    } catch (error) {
      throw partial(error, reopened.length, "reopened", "run undo again to reopen the rest");
    }
  }
  const after = await deps.api.snapshot();
  const open = tabsById(after);
  const mismatches = [
    ...reopened.flatMap(({ tab, record, groupTitle }) =>
      reopenMismatches(after, open[tab.id], record, groupTitle, tab.windowId),
    ),
    ...attentionChanges(before, after),
  ];
  for (const { tab, record } of reopened) {
    const now = open[tab.id];
    if (now && now.windowId === record.windowId && now.index !== record.index) {
      notes.push(`tab ${record.id} reopened at position ${now.index}, was ${record.index}`);
    }
  }
  return {
    kind: TabsOutcomeKind.Reopened,
    tabs: reopened.map(({ tab, record }) => ({ ...opened(open[tab.id] ?? tab), was: record.id })),
    notes,
    mismatches,
  };
}

/**
 * Puts a reopened tab back in its group: the same group when it is still in the window, else
 * the window's group with its title, else a new one with its title, color and collapsed state.
 * A tab that was in no group leaves any group Chrome put it in. Returns the group's title.
 */
async function rejoin(
  api: TabsApi,
  tab: Tab,
  record: ClosedTab,
  windowId: number,
  groupFor: Map<string, number>,
  notes: string[],
): Promise<string | null> {
  if (!record.group) {
    if (tab.groupId !== NO_GROUP) await api.ungroup({ tabIds: [tab.id] });
    return null;
  }
  const { group } = record;
  const key = `${windowId}:${group.id}`;
  const window = findWindow(await api.snapshot(), windowId);
  const live =
    window?.groups.find((g) => g.id === groupFor.get(key)) ??
    window?.groups.find((g) => g.id === group.id) ??
    window?.groups.find((g) => g.title === group.title);
  if (live) {
    if (tab.groupId !== live.id) await api.group({ tabIds: [tab.id], groupId: live.id });
    groupFor.set(key, live.id);
    return live.title;
  }
  const { groupId } = await api.group({ tabIds: [tab.id], windowId });
  if (groupId === NO_GROUP) return null;
  await api.updateGroup({
    groupId,
    title: group.title,
    color: group.color,
    collapsed: group.collapsed,
  });
  groupFor.set(key, groupId);
  notes.push(`group "${group.title}" was gone, so it was created again`);
  return group.title;
}

function reopenMismatches(
  snapshot: Snapshot,
  tab: Tab | undefined,
  record: ClosedTab,
  groupTitle: string | null,
  windowId: number,
): string[] {
  if (!tab) return [`the tab reopened for ${record.id} closed again`];
  const group = findWindow(snapshot, tab.windowId)?.groups.find((g) => g.id === tab.groupId);
  return [
    ...(tab.windowId === windowId
      ? []
      : [`tab ${tab.id} is in window ${tab.windowId}, wanted ${windowId}`]),
    ...(tab.pinned === record.pinned
      ? []
      : [`tab ${tab.id} pinned is ${tab.pinned}, wanted ${record.pinned}`]),
    ...((group?.title ?? null) === (record.group ? groupTitle : null)
      ? []
      : [
          `tab ${tab.id} is in group "${group?.title ?? "none"}", wanted "${record.group?.title ?? "none"}"`,
        ]),
  ];
}

/** Undoes the newest change, whatever kind it was; arrangements go back through `revert`. */
export async function runUndo(
  deps: TabsDeps,
  revert: (entry: Extract<UndoEntry, { kind: EntryKind.Arrange }>) => Promise<Outcome>,
): Promise<Outcome | TabsOutcome> {
  const entry = deps.history.latest();
  if (!entry) throw new PlanError("nothing to undo");
  switch (entry.kind) {
    case EntryKind.Arrange:
      return revert(entry);
    case EntryKind.Open:
      return undoOpen(deps, entry);
    case EntryKind.Close:
      return undoClose(deps, entry);
  }
}

/** An entry for a change that failed: kept when it changed something, dropped otherwise. */
function settleUnfinished(history: UndoHistory, changed: boolean): void {
  if (changed) history.trim();
  else history.drop();
}

function partial(error: unknown, done: number, verb: string, remedy: string): Error {
  if (done === 0) return error instanceof Error ? error : new Error(describeError(error));
  return new PartialChangeError(
    `${describeError(error)}. ${done} tabs ${verb} before it; ${remedy}.`,
  );
}
