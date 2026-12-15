/**
 * A layout: ordered groups for one window, each naming its tabs by id or by URL pattern.
 * Applying it puts pinned tabs first, then the layout's groups in order, then every other tab
 * in its current order and group.
 */
import * as z from "zod";

import { Refusal } from "./guards";
import { PlanError, SkipReason, type Plan } from "./plan";
import { GroupColor, NO_GROUP, type Snapshot, type Tab, type Window } from "./protocol";
import {
  existingKey,
  findWindow,
  newKey,
  pruneGroups,
  targetRefusals,
  unusedColor,
  type Slot,
  type TargetGroup,
} from "./target";

export const LayoutSchema = z.object({
  /** Defaults to the only window, or else the focused one. */
  window: z.number().int().optional(),
  groups: z
    .array(
      z.object({
        title: z.string().min(1),
        color: z.enum(GroupColor).optional(),
        collapsed: z.boolean().optional(),
        tabIds: z.array(z.number().int()).default([]),
        /** Whole-URL patterns; `*` matches any run of characters. */
        urls: z.array(z.string().min(1)).default([]),
      }),
    )
    .min(1)
    .refine((groups) => new Set(groups.map((group) => group.title)).size === groups.length, {
      message: "each group title appears once",
    }),
});
export type Layout = z.output<typeof LayoutSchema>;

/**
 * Whether the whole URL matches the pattern, where `*` matches any run of characters. Matching
 * each literal part at its leftmost place is exact for `*`-only patterns, and linear.
 */
export function matchesPattern(url: string, pattern: string): boolean {
  const [first = "", ...others] = pattern.split("*");
  const last = others.pop();
  if (last === undefined) return url === pattern;
  if (url.length < first.length + last.length) return false;
  if (!url.startsWith(first) || !url.endsWith(last)) return false;
  const end = url.length - last.length;
  let at = first.length;
  for (const middle of others) {
    const found = url.indexOf(middle, at);
    if (found === -1 || found + middle.length > end) return false;
    at = found + middle.length;
  }
  return true;
}

function layoutWindow(snapshot: Snapshot, layout: Layout): Window {
  if (layout.window !== undefined) {
    const window = findWindow(snapshot, layout.window);
    if (!window) throw new PlanError(`no open window ${layout.window}`);
    return window;
  }
  const [only, ...others] = snapshot.windows;
  if (only && others.length === 0) return only;
  const focused = snapshot.windows.find((window) => window.focused);
  if (!focused) throw new PlanError('no window is focused; name one with "window" in the layout');
  return focused;
}

export function planApply(snapshot: Snapshot, layout: Layout): Plan {
  const window = layoutWindow(snapshot, layout);
  const inWindow = new Map(window.tabs.map((tab) => [tab.id, tab]));
  const elsewhere = snapshot.windows
    .filter((other) => other.id !== window.id)
    .flatMap((other) => other.tabs);
  const named = layout.groups.flatMap((group) => group.tabIds);
  const misplaced = elsewhere.find((tab) => named.includes(tab.id));
  if (misplaced) {
    throw new PlanError(
      `tab ${misplaced.id} is in window ${misplaced.windowId}; a layout arranges window ${window.id}, so move it first`,
    );
  }
  const skipped = named
    .filter((id) => !inWindow.has(id))
    .map((tabId) => ({ tabId, reason: SkipReason.Closed }));
  const pinnedNamed = named
    .filter((id) => inWindow.get(id)?.pinned)
    .map((tabId) => ({ refusal: Refusal.Pinned, tabId }));

  const claim = (tab: Tab): number => {
    const byId = layout.groups.findIndex((group) => group.tabIds.includes(tab.id));
    if (byId !== -1) return byId;
    return layout.groups.findIndex((group) =>
      group.urls.some((pattern) => matchesPattern(tab.url, pattern)),
    );
  };
  const unpinned = window.tabs.filter((tab) => !tab.pinned);
  const existingFor = layout.groups.map((group) =>
    window.groups.find((candidate) => candidate.title === group.title),
  );
  const memberOf = (tab: Tab): number => {
    const claimed = claim(tab);
    if (claimed !== -1) return claimed;
    return existingFor.findIndex(
      (existing) => existing !== undefined && existing.id === tab.groupId,
    );
  };
  const layoutKey = (i: number): string => {
    const existing = existingFor[i];
    return existing ? existingKey(existing.id) : newKey(layout.groups[i]?.title ?? "");
  };

  const pinnedSlots: Slot[] = window.tabs
    .filter((tab) => tab.pinned)
    .map((tab) => ({ tabId: tab.id, groupKey: undefined }));
  const groupedSlots: Slot[] = layout.groups.flatMap((_, i) =>
    unpinned
      .filter((tab) => memberOf(tab) === i)
      .map((tab) => ({ tabId: tab.id, groupKey: layoutKey(i) })),
  );
  const restSlots: Slot[] = unpinned
    .filter((tab) => memberOf(tab) === -1)
    .map((tab) => ({
      tabId: tab.id,
      groupKey: tab.groupId === NO_GROUP ? undefined : existingKey(tab.groupId),
    }));

  const planned = layout.groups.reduce<TargetGroup[]>((groups, group, i) => {
    const existing = existingFor[i];
    return [
      ...groups,
      {
        key: layoutKey(i),
        existingId: existing?.id,
        title: group.title,
        color: group.color ?? existing?.color ?? unusedColor([...window.groups, ...groups]),
        collapsed: group.collapsed ?? existing?.collapsed ?? false,
      },
    ];
  }, []);
  const plannedKeys = new Set(planned.map((group) => group.key));
  const others = window.groups
    .filter((group) => !plannedKeys.has(existingKey(group.id)))
    .map((group) => ({
      key: existingKey(group.id),
      existingId: group.id,
      title: group.title,
      color: group.color,
      collapsed: group.collapsed,
    }));
  const target = pruneGroups({
    windowId: window.id,
    slots: [...pinnedSlots, ...groupedSlots, ...restSlots],
    groups: [...planned, ...others],
  });
  const used = new Set(target.groups.map((group) => group.key));
  return {
    targets: [target],
    refusals: [...pinnedNamed, ...targetRefusals(target, snapshot)],
    skipped,
    emptyGroups: layout.groups
      .filter((_, i) => !used.has(layoutKey(i)))
      .map((group) => group.title),
  };
}
