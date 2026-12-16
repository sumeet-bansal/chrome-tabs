/** Human-readable output. `--json` prints the same data as JSON instead. */
import { keyBy } from "es-toolkit";

import { describeRefusal } from "../guards";
import type { HostStatus, Snapshot, Tab, Window } from "../protocol";
import { NO_GROUP } from "../protocol";
import { currentTarget, tabsById, type WindowTarget } from "../target";
import { OutcomeKind, type Outcome } from "./change";
import { TabsOutcomeKind, type OpenedTab, type TabsOutcome } from "./open-close";

const flags = (tab: Tab): string =>
  [
    tab.pinned && "pinned",
    tab.active && "active",
    tab.audible && "audible",
    tab.discarded && "discarded",
  ]
    .filter(Boolean)
    .join(", ");

function tabLine(tab: Tab, indent: string): string {
  const marks = flags(tab);
  return `${indent}${tab.id}  ${tab.title || "(untitled)"}  ${tab.url}${marks ? `  [${marks}]` : ""}`;
}

function renderWindow(window: Window): string[] {
  const groups = keyBy(window.groups, (group) => group.id);
  const lines = [`window ${window.id}${window.focused ? " (focused)" : ""}`];
  window.tabs.forEach((tab, i) => {
    const group = groups[tab.groupId];
    if (group && window.tabs[i - 1]?.groupId !== tab.groupId) {
      lines.push(
        `  group ${group.id} "${group.title}" ${group.color}${group.collapsed ? " collapsed" : ""}`,
      );
    }
    lines.push(tabLine(tab, tab.groupId === NO_GROUP ? "  " : "    "));
  });
  return lines;
}

export function renderList(snapshot: Snapshot): string {
  return snapshot.windows.flatMap(renderWindow).join("\n");
}

export function renderStatus(
  status: HostStatus,
  counts: { windows: number; tabs: number },
): string {
  return [
    `connected: yes, ${counts.windows} windows, ${counts.tabs} tabs`,
    `extension: ${status.extensionVersion ?? "unknown"}`,
    `host: ${status.hostVersion}`,
    ...(status.connectedAt ? [`since: ${status.connectedAt}`] : []),
  ].join("\n");
}

function renderTarget(target: WindowTarget, snapshot: Snapshot): string[] {
  const tabs = tabsById(snapshot);
  const window = snapshot.windows.find((candidate) => candidate.id === target.windowId);
  const before = window ? currentTarget(window).slots : [];
  const wasAt = new Map(before.map((slot, i) => [slot.tabId, { i, groupKey: slot.groupKey }]));
  const groups = keyBy(target.groups, (group) => group.key);
  const lines = [`window ${target.windowId}`];
  target.slots.forEach((slot, i) => {
    const group = slot.groupKey === undefined ? undefined : groups[slot.groupKey];
    if (group && target.slots[i - 1]?.groupKey !== slot.groupKey) {
      const isNew = group.existingId === undefined ? " (new)" : "";
      lines.push(
        `  group "${group.title}" ${group.color}${group.collapsed ? " collapsed" : ""}${isNew}`,
      );
    }
    const tab = tabs[slot.tabId];
    const was = wasAt.get(slot.tabId);
    const changes = [
      was?.groupKey !== slot.groupKey && "regrouped",
      was !== undefined && was.i !== i && "moved",
      was === undefined && "from another window",
    ].filter(Boolean);
    const indent = group ? "    " : "  ";
    const base = tab ? tabLine(tab, indent) : `${indent}${slot.tabId}`;
    lines.push(changes.length > 0 ? `${base}  <- ${changes.join(", ")}` : base);
  });
  return lines;
}

const openedLine = (tab: OpenedTab): string =>
  `  ${tab.id}  ${tab.url}  window ${tab.windowId}, position ${tab.index}${tab.groupId === NO_GROUP ? "" : `, group ${tab.groupId}`}`;

const mismatchLines = (mismatches: readonly string[]): string[] =>
  mismatches.map((mismatch) => `MISMATCH: ${mismatch}`);

export function renderOutcome(outcome: Outcome | TabsOutcome): string {
  switch (outcome.kind) {
    case TabsOutcomeKind.Opened:
      return [
        "opened:",
        ...outcome.tabs.map(openedLine),
        ...mismatchLines(outcome.mismatches),
      ].join("\n");
    case TabsOutcomeKind.ClosePlanned:
      return [
        "dry run, nothing closed. Would close:",
        ...outcome.tabs.map((tab) => tabLine(tab, "  ")),
        ...outcome.skipped.map((skip) => `skipped tab ${skip.tabId}: ${skip.reason}`),
      ].join("\n");
    case TabsOutcomeKind.Closed:
      return [
        outcome.tabs.length > 0 ? "closed:" : "nothing to close",
        ...outcome.tabs.map((tab) => `  ${tab.id}  ${tab.title || "(untitled)"}  ${tab.url}`),
        ...outcome.skipped.map((skip) => `skipped tab ${skip.tabId}: ${skip.reason}`),
        ...mismatchLines(outcome.mismatches),
      ].join("\n");
    case TabsOutcomeKind.Reopened:
      return [
        "reopened in the background (history and form input are not restored):",
        ...outcome.tabs.map((tab) => `${openedLine(tab)}  (was ${tab.was})`),
        ...outcome.notes,
        ...mismatchLines(outcome.mismatches),
      ].join("\n");
    case TabsOutcomeKind.Focused:
      return [
        `focused tab ${outcome.tabId} in window ${outcome.windowId}`,
        ...(outcome.unchecked === null
          ? []
          : [`NOT CHECKED: reading the windows back failed: ${outcome.unchecked}`]),
        ...mismatchLines(outcome.mismatches),
      ].join("\n");
    case OutcomeKind.Refused:
      return [
        "refused, nothing changed:",
        ...outcome.refusals.map((r) => `  ${describeRefusal(r)}`),
      ].join("\n");
    case OutcomeKind.Planned:
      return [
        "dry run, nothing changed. Planned result:",
        ...outcome.plan.targets.flatMap((target) => renderTarget(target, outcome.snapshot)),
        ...outcome.plan.skipped.map((skip) => `skipped tab ${skip.tabId}: ${skip.reason}`),
        ...outcome.plan.emptyGroups.map((title) => `no tab matched group "${title}"`),
      ].join("\n");
    case OutcomeKind.Applied:
      return [
        outcome.changed ? "applied" : "already in place, nothing changed",
        ...outcome.skipped.map((skip) => `skipped tab ${skip.tabId}: ${skip.reason}`),
        ...outcome.emptyGroups.map((title) => `no tab matched group "${title}"`),
        ...mismatchLines(outcome.mismatches),
      ].join("\n");
  }
}
