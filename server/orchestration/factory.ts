import type { StudioDatabase } from "../db/client";
import type { MilestonePlanInput } from "../projects/service";
import { assertSpaceOperational } from "../spaces/service";

export type IssueFailureCategory =
  | "security"
  | "data_integrity"
  | "frozen_acceptance"
  | "ux_polish"
  | "minor_perf";

/**
 * ADR-012: Security, data integrity, and frozen acceptance failures MUST NEVER be silently deferred
 * by the Orchestrator.
 */
export function evaluateOrchestratorDeferAllowed(category: IssueFailureCategory): {
  allowed: boolean;
  reason: string;
} {
  if (
    category === "security" ||
    category === "data_integrity" ||
    category === "frozen_acceptance"
  ) {
    return { allowed: false, reason: `SILENT_DEFER_FORBIDDEN:${category}` };
  }
  return { allowed: true, reason: "NON_CRITICAL_DEFER_ALLOWED" };
}

/**
 * ADR-012: Objective spec_conflict trigger line — escalate only when a frozen constraint is
 * violated, an external contract changes, or cost exceeds threshold.
 */
export function shouldEscalateSpecConflict(signals: {
  violatesFrozenConstraint: boolean;
  changesExternalContract: boolean;
  exceedsCostThreshold: boolean;
}): { escalate: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (signals.violatesFrozenConstraint) reasons.push("VIOLATES_FROZEN_CONSTRAINT");
  if (signals.changesExternalContract) reasons.push("CHANGES_EXTERNAL_CONTRACT");
  if (signals.exceedsCostThreshold) reasons.push("EXCEEDS_COST_THRESHOLD");
  return { escalate: reasons.length > 0, reasons };
}

export function startMilestoneExecution(
  studioDb: StudioDatabase,
  params: { spaceId: string; projectId: string; milestoneId: string; nowIso?: string },
): void {
  assertSpaceOperational(studioDb, params.spaceId);
  const now = params.nowIso ?? new Date().toISOString();
  studioDb.transaction(() => {
    studioDb.db
      .prepare("UPDATE projects SET phase = 'executing' WHERE space_id = ? AND id = ?")
      .run(params.spaceId, params.projectId);
    studioDb.db
      .prepare(
        `UPDATE milestones
         SET status = 'active', last_progress_at = ?
         WHERE space_id = ? AND project_id = ? AND id = ?`,
      )
      .run(now, params.spaceId, params.projectId, params.milestoneId);
  });
}

/**
 * Returns queued Issue IDs whose dependencies inside the Milestone DAG are all merged_to_milestone.
 */
export function selectReadyIssues(
  studioDb: StudioDatabase,
  params: { spaceId: string; projectId: string; milestoneId: string },
): string[] {
  const msRow = studioDb.db
    .prepare(
      `SELECT execution_baseline_revision_id
       FROM milestones
       WHERE space_id = ? AND project_id = ? AND id = ?`,
    )
    .get(params.spaceId, params.projectId, params.milestoneId) as
    | { execution_baseline_revision_id: string }
    | undefined;
  if (!msRow) return [];

  const revRow = studioDb.db
    .prepare("SELECT task_tree_json FROM project_revisions WHERE space_id = ? AND id = ?")
    .get(params.spaceId, msRow.execution_baseline_revision_id) as
    | { task_tree_json: string }
    | undefined;
  if (!revRow) return [];

  const tree = JSON.parse(revRow.task_tree_json) as MilestonePlanInput[];
  const msPlan = tree.find((m) => m.id === params.milestoneId);
  if (!msPlan) return [];

  const issueRows = studioDb.db
    .prepare(
      `SELECT id, status FROM issues
       WHERE space_id = ? AND project_id = ? AND milestone_id = ?`,
    )
    .all(params.spaceId, params.projectId, params.milestoneId) as Array<{
    id: string;
    status: string;
  }>;

  const statusById = new Map(issueRows.map((r) => [r.id, r.status]));
  const ready: string[] = [];

  for (const issue of msPlan.issues) {
    if (statusById.get(issue.id) !== "queued") continue;
    const depsSatisfied = issue.dependsOnIssueIds.every(
      (depId) => statusById.get(depId) === "merged_to_milestone",
    );
    if (depsSatisfied) ready.push(issue.id);
  }
  return ready;
}

export interface ReworkOutcome {
  escalated: boolean;
  escalationReason?: "ISSUE_MAX_ATTEMPTS_REACHED" | "MILESTONE_MAX_REWORK_REACHED";
  issueAttemptCount: number;
  milestoneReworkCount: number;
}

/**
 * Records an Issue rework attempt while tracking BOTH per-Issue `max_attempts`
 * and Milestone-wide `max_total_rework` to prevent cross-issue ping-pong budget exhaustion.
 */
export function recordIssueRework(
  studioDb: StudioDatabase,
  params: { spaceId: string; projectId: string; milestoneId: string; issueId: string; nowIso?: string },
): ReworkOutcome {
  assertSpaceOperational(studioDb, params.spaceId);
  const now = params.nowIso ?? new Date().toISOString();

  return studioDb.transaction(() => {
    const issue = studioDb.db
      .prepare(
        `SELECT attempt_count, max_attempts FROM issues
         WHERE space_id = ? AND project_id = ? AND milestone_id = ? AND id = ?`,
      )
      .get(params.spaceId, params.projectId, params.milestoneId, params.issueId) as
      | { attempt_count: number; max_attempts: number }
      | undefined;

    const milestone = studioDb.db
      .prepare(
        `SELECT total_rework_count, max_total_rework FROM milestones
         WHERE space_id = ? AND project_id = ? AND id = ?`,
      )
      .get(params.spaceId, params.projectId, params.milestoneId) as
      | { total_rework_count: number; max_total_rework: number }
      | undefined;

    if (!issue || !milestone) {
      throw new Error(`ISSUE_OR_MILESTONE_NOT_FOUND:${params.milestoneId}:${params.issueId}`);
    }

    const nextIssueAttempts = issue.attempt_count + 1;
    const nextMilestoneRework = milestone.total_rework_count + 1;

    const issueExhausted = nextIssueAttempts >= issue.max_attempts;
    const milestoneExhausted = nextMilestoneRework >= milestone.max_total_rework;
    const escalated = issueExhausted || milestoneExhausted;

    studioDb.db
      .prepare(
        `UPDATE issues
         SET attempt_count = ?, status = ?
         WHERE space_id = ? AND id = ?`,
      )
      .run(nextIssueAttempts, escalated ? "escalated" : "implementing", params.spaceId, params.issueId);

    studioDb.db
      .prepare(
        `UPDATE milestones
         SET total_rework_count = ?, status = CASE WHEN ? THEN 'blocked' ELSE status END, last_progress_at = ?
         WHERE space_id = ? AND id = ?`,
      )
      .run(nextMilestoneRework, milestoneExhausted ? 1 : 0, now, params.spaceId, params.milestoneId);

    return {
      escalated,
      escalationReason: milestoneExhausted
        ? "MILESTONE_MAX_REWORK_REACHED"
        : issueExhausted
          ? "ISSUE_MAX_ATTEMPTS_REACHED"
          : undefined,
      issueAttemptCount: nextIssueAttempts,
      milestoneReworkCount: nextMilestoneRework,
    };
  });
}

/**
 * Serialized rebase + re-verification before merging an Issue into the Milestone integration branch.
 */
export async function mergeIssueWithSerialRebase(
  studioDb: StudioDatabase,
  params: {
    spaceId: string;
    projectId: string;
    milestoneId: string;
    issueId: string;
    integrationBranchesByRepo: Record<string, string>;
    rebaseAndReverify: () => Promise<{ ok: boolean; reason: string }>;
    nowIso?: string;
  },
): Promise<{ merged: boolean; reason: string }> {
  assertSpaceOperational(studioDb, params.spaceId);
  const verification = await params.rebaseAndReverify();
  const now = params.nowIso ?? new Date().toISOString();

  if (!verification.ok) {
    recordIssueRework(studioDb, {
      spaceId: params.spaceId,
      projectId: params.projectId,
      milestoneId: params.milestoneId,
      issueId: params.issueId,
      nowIso: now,
    });
    return { merged: false, reason: `REBASE_REVERIFY_FAILED:${verification.reason}` };
  }

  studioDb.transaction(() => {
    studioDb.db
      .prepare("UPDATE issues SET status = 'merged_to_milestone' WHERE space_id = ? AND id = ?")
      .run(params.spaceId, params.issueId);
    studioDb.db
      .prepare(
        `UPDATE milestones
         SET integration_branches_json = ?, last_progress_at = ?
         WHERE space_id = ? AND id = ?`,
      )
      .run(JSON.stringify(params.integrationBranchesByRepo), now, params.spaceId, params.milestoneId);
  });

  return { merged: true, reason: "MERGED_AFTER_SERIAL_REBASE" };
}

export interface StalledMilestoneAlert {
  milestoneId: string;
  projectId: string;
  stalledMinutes: number;
  lastProgressAt: string;
}

/**
 * 30-minute Heartbeat Watchdog (ADR-012): surfaces silently stalled active/verifying Milestones.
 */
export function detectStalledMilestones(
  studioDb: StudioDatabase,
  params: { spaceId: string; nowIso?: string; timeoutMinutes?: number },
): StalledMilestoneAlert[] {
  const timeoutMinutes = params.timeoutMinutes ?? 30;
  const nowMs = Date.parse(params.nowIso ?? new Date().toISOString());

  const rows = studioDb.db
    .prepare(
      `SELECT id, project_id, last_progress_at
       FROM milestones
       WHERE space_id = ? AND status IN ('active', 'verifying')`,
    )
    .all(params.spaceId) as Array<{
    id: string;
    project_id: string;
    last_progress_at: string;
  }>;

  const stalled: StalledMilestoneAlert[] = [];
  for (const row of rows) {
    const elapsedMinutes = Math.floor((nowMs - Date.parse(row.last_progress_at)) / 60_000);
    if (elapsedMinutes >= timeoutMinutes) {
      stalled.push({
        milestoneId: row.id,
        projectId: row.project_id,
        stalledMinutes: elapsedMinutes,
        lastProgressAt: row.last_progress_at,
      });
    }
  }
  return stalled;
}
