/**
 * The one sequence every change runs: read the windows, plan, refuse or preview, record the
 * affected windows for undo, converge, and report what applied.
 */
import { uniqBy } from "es-toolkit";

import type { TabsApi } from "../client";
import { converge, type Pace } from "../converge";
import type { Refused } from "../guards";
import { PlanError, planUndo, SkipReason, type Plan, type Skip } from "../plan";
import type { Snapshot } from "../protocol";
import { findWindow } from "../target";
import type { UndoHistory } from "../undo";

export enum ChangeMode {
  /** Change the tabs and record the change for undo. */
  Apply = "apply",
  /** Plan only. */
  DryRun = "dry-run",
  /** Revert the newest recorded change and remove it from the history. */
  Undo = "undo",
}

export enum OutcomeKind {
  Refused = "refused",
  Planned = "planned",
  Applied = "applied",
}

export type Outcome =
  | { kind: OutcomeKind.Refused; refusals: Refused[] }
  | { kind: OutcomeKind.Planned; plan: Plan; snapshot: Snapshot }
  | {
      kind: OutcomeKind.Applied;
      changed: boolean;
      skipped: Skip[];
      emptyGroups: string[];
      mismatches: string[];
      groupIds: Record<string, number>;
    };

/** What to change: a planned change, its preview, or the newest change reverted. */
export type ChangeRequest =
  | { mode: ChangeMode.Apply | ChangeMode.DryRun; planner: (snapshot: Snapshot) => Plan }
  | { mode: ChangeMode.Undo };

export type ChangeDeps = { api: TabsApi; history: UndoHistory; pace: Pace; now: () => Date };

export async function runChange(
  deps: ChangeDeps,
  command: string,
  request: ChangeRequest,
): Promise<Outcome> {
  const { mode } = request;
  const snapshot = await deps.api.snapshot();
  const plan = planFor(deps, request, snapshot);
  if (plan.refusals.length > 0) {
    return {
      kind: OutcomeKind.Refused,
      refusals: uniqBy(plan.refusals, (r) => `${r.refusal}:${r.tabId}`),
    };
  }
  switch (mode) {
    case ChangeMode.DryRun:
      return { kind: OutcomeKind.Planned, plan, snapshot };
    case ChangeMode.Apply:
      deps.history.push({
        command,
        at: deps.now().toISOString(),
        windows: plan.targets.flatMap((target) => findWindow(snapshot, target.windowId) ?? []),
      });
      break;
    case ChangeMode.Undo:
      break;
  }
  const result = await converge(deps.api, plan.targets, deps.pace);
  // Undo consumes its entry; a change that changed nothing leaves nothing to undo.
  if (mode === ChangeMode.Undo || !result.changed) deps.history.drop();
  return {
    kind: OutcomeKind.Applied,
    changed: result.changed,
    skipped: uniqBy(
      [...plan.skipped, ...result.closed.map((tabId) => ({ tabId, reason: SkipReason.Closed }))],
      (skip) => skip.tabId,
    ),
    emptyGroups: plan.emptyGroups,
    mismatches: result.mismatches,
    groupIds: Object.fromEntries(result.groupIds),
  };
}

function planFor(deps: ChangeDeps, request: ChangeRequest, snapshot: Snapshot): Plan {
  switch (request.mode) {
    case ChangeMode.Apply:
    case ChangeMode.DryRun:
      return request.planner(snapshot);
    case ChangeMode.Undo: {
      const entry = deps.history.latest();
      if (!entry) throw new PlanError("nothing to undo");
      return planUndo(snapshot, entry.windows);
    }
  }
}
