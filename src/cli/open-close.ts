/**
 * The commands that open, close and focus tabs, and undo for `open` and `close`. Each reads
 * the windows first, records what undo needs before it changes anything, and reads them back
 * after to check the change and that nothing else on screen moved.
 */
import { uniqBy } from "es-toolkit";

import { RemoteError, type TabsApi } from "../client";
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
import {
  NO_GROUP,
  type ClosedTab,
  type GroupColor,
  type Method,
  type Params,
  type Snapshot,
  type Tab,
} from "../protocol";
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
  | {
      kind: TabsOutcomeKind.Focused;
      tabId: number;
      windowId: number;
      mismatches: string[];
      /** Why the windows could not be read back to check the focus, when they could not. */
      unchecked: string | null;
    };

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
 * Creates one tab. When the request fails, a tab Chrome created anyway (its reply was lost)
 * is found by window and URL among tabs not in `known`, so it is never created twice.
 */
async function createTab(
  api: TabsApi,
  params: Params<Method.OpenTab>,
  known: ReadonlySet<number>,
): Promise<Tab> {
  try {
    return (await api.openTab(params)).tab;
  } catch (error) {
    // The extension answered with a refusal or failure: Chrome created nothing.
    if (error instanceof RemoteError) throw error;
    const snapshot = await api.snapshot().catch(() => undefined);
    const created =
      snapshot &&
      findWindow(snapshot, params.windowId)?.tabs.find(
        (tab) => !known.has(tab.id) && tab.url === params.url,
      );
    if (created) return created;
    throw error;
  }
}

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
  const entry = {
    kind: EntryKind.Open as const,
    command,
    at: at(deps),
    tabs: [] as { id: number; url: string }[],
  };
  const known = new Set(Object.keys(tabsById(before)).map(Number));
  deps.history.push(entry);
  try {
    for (const [i, url] of request.urls.entries()) {
      const tab = await createTab(
        deps.api,
        {
          windowId: place.windowId,
          url,
          index: place.index + i,
          active: request.active,
          pinned: false,
        },
        known,
      );
      known.add(tab.id);
      entry.tabs.push({ id: tab.id, url: tab.url });
      deps.history.replaceLatest(entry);
    }
  } catch (error) {
    settleUnfinished(deps.history, entry.tabs.length > 0);
    throw partial(error, entry.tabs.length, "opened", "run undo to close them");
  }
  deps.history.trim();
  const tabIds = entry.tabs.map((tab) => tab.id);
  try {
    const mismatches = request.group ? await groupOpened(deps.api, tabIds, request.group) : [];
    const after = await deps.api.snapshot();
    const open = tabsById(after);
    const [first] = tabIds;
    const expected = new Map<number, number>(
      request.active && first !== undefined ? [[place.windowId, first]] : [],
    );
    mismatches.push(
      ...tabIds.flatMap((id, i) => {
        const tab = open[id];
        if (!tab) return [`tab ${id} closed right after opening`];
        if (tab.windowId !== place.windowId) {
          return [`tab ${id} is in window ${tab.windowId}, wanted ${place.windowId}`];
        }
        return request.group || tab.index === place.index + i
          ? []
          : [`tab ${id} is at position ${tab.index}, wanted ${place.index + i}`];
      }),
      ...attentionChanges(before, after, expected),
    );
    return {
      kind: TabsOutcomeKind.Opened,
      tabs: tabIds.flatMap((id) => {
        const tab = open[id];
        return tab ? [opened(tab)] : [];
      }),
      mismatches,
    };
  } catch (error) {
    throw new PartialChangeError(
      `${describeError(error)}. The tabs ${tabIds.join(", ")} opened; run undo to close them.`,
    );
  }
}

/**
 * Puts newly opened tabs in the group titled `title`, as `group` does. The color applies only
 * to a group this creates: undo of `open` closes tabs and cannot put an existing group's color
 * back.
 */
async function groupOpened(
  api: TabsApi,
  tabIds: readonly number[],
  { title, color }: { title: string; color: GroupColor | undefined },
): Promise<string[]> {
  const snapshot = await api.snapshot();
  const windowId = tabsById(snapshot)[tabIds[0] ?? -1]?.windowId;
  const exists = snapshot.windows.some(
    (window) => window.id === windowId && window.groups.some((group) => group.title === title),
  );
  const plan = planGroup(snapshot, tabIds, title, exists ? undefined : color);
  if (plan.refusals.length > 0) {
    throw new PlanError(
      `grouping them was refused: ${plan.refusals.map(describeRefusal).join("; ")}`,
    );
  }
  const result = await converge(api, plan.targets, new Set(), async () => {});
  return [...result.mismatches];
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
  if (dryRun) {
    return { kind: TabsOutcomeKind.ClosePlanned, tabs: plan.tabs, skipped: plan.skipped };
  }
  const [first, ...rest] = plan.tabs.map((tab) => tab.id);
  if (first === undefined) throw new Error("unreachable: a close plan without tabs");
  // Recorded first, so tabs closed by a command that then fails can still be reopened. Undo
  // passes over any record whose tab is still open, so a record for a tab that never closed
  // cannot make a second copy.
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
            `${describeError(error)}. Some tabs may have closed; run undo to reopen any that did.`,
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
  const after = await deps.api.snapshot().catch((error: unknown) => {
    throw new PartialChangeError(
      `${describeError(error)}. Tabs ${result.closed.map((tab) => tab.id).join(", ")} closed but could not be checked; run undo to reopen them.`,
    );
  });
  const open = tabsById(after);
  const closedActive = new Map<number, "any">(
    plan.tabs.filter((tab) => tab.active).map((tab) => [tab.windowId, "any"]),
  );
  return {
    kind: TabsOutcomeKind.Closed,
    tabs: result.closed,
    skipped: [...plan.skipped, ...skippedFor(result.skipped, SkipReason.Closed)],
    mismatches: [
      ...result.closed.filter((tab) => open[tab.id]).map((tab) => `tab ${tab.id} is still open`),
      ...attentionChanges(before, after, closedActive),
    ],
  };
}

/** Whether the record's tab is still open on the same page, so it never closed. */
const stillOpen = (open: Record<number, Tab>, record: { id: number; url: string }): boolean =>
  open[record.id]?.url === record.url;

/**
 * After a close failed partway, keeps in the newest entry only the tabs that did close, so undo
 * never opens a second copy of a tab that is still open.
 */
async function keepClosedOnly(deps: TabsDeps): Promise<number> {
  const entry = deps.history.latest();
  if (entry?.kind !== EntryKind.Close) return 0;
  const open = tabsById(await deps.api.snapshot());
  // Within one command an id names one tab, so a tab still listed did not close, whatever page
  // it shows now.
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
  // Chrome has raised the window by now: a failed read leaves the focus done but unchecked.
  const after = await deps.api.snapshot().catch((error: unknown) => describeError(error));
  if (typeof after === "string") {
    return { kind: TabsOutcomeKind.Focused, tabId, windowId, mismatches: [], unchecked: after };
  }
  const window = findWindow(after, windowId);
  const tab = window?.tabs.find((candidate) => candidate.id === tabId);
  return {
    kind: TabsOutcomeKind.Focused,
    tabId,
    windowId,
    unchecked: null,
    mismatches: [
      ...(tab?.active ? [] : [`tab ${tabId} is not the active tab of window ${windowId}`]),
      ...(window?.focused ? [] : [`window ${windowId} is not focused`]),
    ],
  };
}

/**
 * Closes the tabs an `open` opened that still show the page they opened on. A tab that
 * navigated is the person's now, and so is any id after a browser restart, which Chrome may
 * have given to another tab: both are passed over. It refuses to close any window's active
 * tab, so no window's view changes.
 */
export async function undoOpen(
  deps: TabsDeps,
  entry: Extract<UndoEntry, { kind: EntryKind.Open }>,
): Promise<TabsOutcome> {
  const before = await deps.api.snapshot();
  const open = tabsById(before);
  const closing = entry.tabs.filter((tab) => stillOpen(open, tab)).map((tab) => tab.id);
  const skipped = [
    ...skippedFor(
      entry.tabs.filter((tab) => !open[tab.id]).map((tab) => tab.id),
      SkipReason.Closed,
    ),
    ...skippedFor(
      entry.tabs.filter((tab) => open[tab.id] && !stillOpen(open, tab)).map((tab) => tab.id),
      SkipReason.Navigated,
    ),
  ];
  const [first, ...rest] = closing;
  if (first === undefined) {
    deps.history.drop();
    return { kind: TabsOutcomeKind.Closed, tabs: [], skipped, mismatches: [] };
  }
  const plan = planClose(before, closing, false);
  const refusals = plan.refusals.filter((r) => r.refusal !== Refusal.NotReopenable);
  if (refusals.length > 0) return { kind: OutcomeKind.Refused, refusals };
  const result = await deps.api.closeTabs({
    tabIds: [first, ...rest],
    force: false,
    reopenable: false,
  });
  const afterSnapshot = await deps.api.snapshot();
  const after = tabsById(afterSnapshot);
  const mismatches = [
    ...closing.filter((id) => after[id]).map((id) => `tab ${id} is still open`),
    ...attentionChanges(before, afterSnapshot),
  ];
  if (mismatches.length === 0) deps.history.drop();
  return { kind: TabsOutcomeKind.Closed, tabs: result.closed, skipped, mismatches };
}

const skippedFor = (ids: readonly number[], reason: SkipReason): Skip[] =>
  ids.map((tabId) => ({ tabId, reason }));

/**
 * Reopens closed tabs in the background where they were: same window and position, pinned as
 * they were, in their group, or in a group recreated by title and color. Pages load fresh, so
 * back and forward history and form input are gone. A record whose tab is still open is passed
 * over. Each reopened tab leaves the entry at once, and older entries learn its new id, so
 * running undo again after a failure finishes the rest without opening any twice.
 */
export async function undoClose(
  deps: TabsDeps,
  entry: Extract<UndoEntry, { kind: EntryKind.Close }>,
): Promise<TabsOutcome> {
  const before = await deps.api.snapshot();
  const open = tabsById(before);
  const notes = entry.tabs
    .filter((record) => stillOpen(open, record))
    .map((record) => `tab ${record.id} never closed, so it was not reopened`);
  const reopenings = planReopen(
    before,
    entry.tabs.filter((record) => !stillOpen(open, record)),
  );
  const reopened: { tab: Tab; record: ClosedTab; groupTitle: string | null }[] = [];
  /** The live group each closed group's tabs go back into, by window and old group id. */
  const groupFor = new Map<string, number>();
  const known = new Set(Object.keys(open).map(Number));
  let remaining = reopenings.map(({ record }) => record);
  // Every recorded tab is still open: nothing to reopen, so the entry gives way to older ones.
  if (remaining.length === 0) deps.history.drop();
  /** Old group ids this undo restores: a title lookup never takes another record's own group. */
  const reserved = new Set(entry.tabs.flatMap((record) => (record.group ? [record.group.id] : [])));
  const consume = (record: ClosedTab, tab: Tab) => {
    remaining = remaining.filter((other) => other !== record);
    if (remaining.length > 0) deps.history.replaceLatest({ ...entry, tabs: remaining });
    else deps.history.drop();
    deps.history.remapTabIds(new Map([[record.id, tab.id]]));
  };
  for (const { record, windowId, index, movedFromWindow } of reopenings) {
    const tab = await createTab(
      deps.api,
      { windowId, url: record.url, index, active: false, pinned: record.pinned },
      known,
    ).catch((error: unknown) => {
      throw partial(error, reopened.length, "reopened", "run undo again to reopen the rest");
    });
    known.add(tab.id);
    consume(record, tab);
    const done = { tab, record, groupTitle: null as string | null };
    reopened.push(done);
    if (movedFromWindow) {
      notes.push(
        `tab ${record.id} reopened in window ${windowId}: window ${record.windowId} closed`,
      );
    }
    try {
      done.groupTitle = await rejoin(
        deps.api,
        tab,
        record,
        windowId,
        { groupFor, reserved },
        notes,
      );
    } catch (error) {
      const rest = remaining.length > 0 ? "; run undo again to reopen the rest" : "";
      throw new PartialChangeError(
        `${describeError(error)}. ${reopened.length} tabs reopened, but tab ${tab.id} could not rejoin group "${record.group?.title ?? ""}"${rest}.`,
      );
    }
  }
  const after = await deps.api.snapshot();
  const now = tabsById(after);
  const mismatches = [
    ...reopened.flatMap(({ tab, record, groupTitle }) =>
      reopenMismatches(after, now[tab.id], record, groupTitle, tab.windowId),
    ),
    ...attentionChanges(before, after),
  ];
  for (const { tab, record } of reopened) {
    const live = now[tab.id];
    if (live && live.windowId === record.windowId && live.index !== record.index) {
      notes.push(`tab ${record.id} reopened at position ${live.index}, was ${record.index}`);
    }
  }
  return {
    kind: TabsOutcomeKind.Reopened,
    tabs: reopened.map(({ tab, record }) => ({ ...opened(now[tab.id] ?? tab), was: record.id })),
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
  { groupFor, reserved }: { groupFor: Map<string, number>; reserved: ReadonlySet<number> },
  notes: string[],
): Promise<string | null> {
  if (!record.group) {
    if (tab.groupId !== NO_GROUP) await api.ungroup({ tabIds: [tab.id] });
    return null;
  }
  const { group } = record;
  const key = `${windowId}:${group.id}`;
  const window = findWindow(await api.snapshot(), windowId);
  // A title lookup never takes a group recreated for another closed group, another record's own
  // surviving group, or any untitled group, so two closed groups with one title stay two.
  const claimed = new Set([
    ...[...groupFor].filter(([other]) => other !== key).map(([, id]) => id),
    ...[...reserved].filter((id) => id !== group.id),
  ]);
  const live =
    window?.groups.find((g) => g.id === groupFor.get(key)) ??
    window?.groups.find((g) => g.id === group.id && !claimed.has(g.id)) ??
    (group.title === ""
      ? undefined
      : window?.groups.find((g) => g.title === group.title && !claimed.has(g.id)));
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
