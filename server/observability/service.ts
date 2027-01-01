import { randomUUID } from "node:crypto";
import { sha256Hex } from "../../shared/hash";
import type { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";

export type ObservabilitySource = "telemetry" | "crash" | "log_summary" | "local_script";
export type ObservabilitySeverity = "critical" | "warning" | "info";

export interface ObservabilityEventRecord {
  id: string;
  spaceId: string;
  projectId: string;
  source: ObservabilitySource;
  severity: ObservabilitySeverity;
  fingerprint: string;
  occurrenceCount: number;
  linkedMilestoneId: string | null;
  linkedCommitSha: string | null;
  readonlyDiagnosis: string;
  suggestedDecisionBriefId: string | null;
  status: "open" | "triaged" | "resolved" | "ignored";
  firstSeenAt: string;
  lastSeenAt: string;
}

interface RawObsRow {
  id: string;
  space_id: string;
  project_id: string;
  source: ObservabilitySource;
  severity: ObservabilitySeverity;
  fingerprint: string;
  occurrence_count: number;
  linked_milestone_id: string | null;
  linked_commit_sha: string | null;
  readonly_diagnosis: string;
  suggested_decision_brief_id: string | null;
  status: "open" | "triaged" | "resolved" | "ignored";
  first_seen_at: string;
  last_seen_at: string;
}

function mapObs(row: RawObsRow): ObservabilityEventRecord {
  return {
    id: row.id,
    spaceId: row.space_id,
    projectId: row.project_id,
    source: row.source,
    severity: row.severity,
    fingerprint: row.fingerprint,
    occurrenceCount: row.occurrence_count,
    linkedMilestoneId: row.linked_milestone_id,
    linkedCommitSha: row.linked_commit_sha,
    readonlyDiagnosis: row.readonly_diagnosis,
    suggestedDecisionBriefId: row.suggested_decision_brief_id,
    status: row.status,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  };
}

/**
 * Ingests post-deploy telemetry/crash/log/script alerts with fingerprint deduplication.
 * Produces ONLY a read-only diagnosis and optional pending Decision Brief draft —
 * never autonomously executes code writes or deployments.
 */
export function ingestObservabilityEvent(
  studioDb: StudioDatabase,
  input: {
    spaceId: string;
    projectId: string;
    source: ObservabilitySource;
    severity: ObservabilitySeverity;
    fingerprint: string;
    linkedMilestoneId?: string | null;
    linkedCommitSha?: string | null;
    readonlyDiagnosis: string;
    authorityUserId?: string;
    nowIso?: string;
  },
): { deduplicated: boolean; event: ObservabilityEventRecord } {
  assertSpaceOperational(studioDb, input.spaceId);
  const now = input.nowIso ?? new Date().toISOString();

  return studioDb.transaction(() => {
    const existing = studioDb.db
      .prepare(
        `SELECT * FROM observability_events
         WHERE space_id = ? AND project_id = ? AND fingerprint = ?`,
      )
      .get(input.spaceId, input.projectId, input.fingerprint) as unknown as RawObsRow | undefined;

    if (existing) {
      studioDb.db
        .prepare(
          `UPDATE observability_events
           SET occurrence_count = occurrence_count + 1, last_seen_at = ?
           WHERE space_id = ? AND id = ?`,
        )
        .run(now, input.spaceId, existing.id);

      const updated = studioDb.db
        .prepare("SELECT * FROM observability_events WHERE space_id = ? AND id = ?")
        .get(input.spaceId, existing.id) as unknown as RawObsRow;
      return { deduplicated: true, event: mapObs(updated) };
    }

    let suggestedBriefId: string | null = null;
    if (input.linkedMilestoneId && input.severity !== "info") {
      const project = studioDb.db
        .prepare("SELECT execution_baseline_revision_id FROM projects WHERE space_id = ? AND id = ?")
        .get(input.spaceId, input.projectId) as
        | { execution_baseline_revision_id: string | null }
        | undefined;

      if (project?.execution_baseline_revision_id) {
        suggestedBriefId = `brief_obs_${randomUUID()}`;
        const briefPayload = {
          requirements: {
            targetOutcome: `Read-only incident triage for ${input.fingerprint}`,
            executionBaselineRevisionId: project.execution_baseline_revision_id,
            authorityLabel: input.authorityUserId ?? "space-owner",
          },
          solutionAndCost: {
            mechanismSummary: "Draft Fast Hotfix proposal (no automated mutation executed)",
            costAndTradeoffs: ["Requires human confirmation before launching fix"],
          },
          observedBehavior: {
            source: input.source,
            severity: input.severity,
            linkedCommitSha: input.linkedCommitSha ?? null,
            readonlyDiagnosis: input.readonlyDiagnosis,
          },
          verdictAndActions: {
            recommendedVerdict: input.severity === "critical" ? "fix_now" : "ask",
          },
        };

        studioDb.db
          .prepare(
            `INSERT INTO decision_briefs (
              id, space_id, project_id, milestone_id, execution_baseline_revision_id,
              candidate_manifest_hash, trigger, authority_user_id, status, payload_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'observability_alert', ?, 'pending', ?, ?)`,
          )
          .run(
            suggestedBriefId,
            input.spaceId,
            input.projectId,
            input.linkedMilestoneId,
            project.execution_baseline_revision_id,
            sha256Hex(input.linkedCommitSha ?? input.fingerprint),
            input.authorityUserId ?? "space-owner",
            JSON.stringify(briefPayload),
            now,
          );
      }
    }

    const eventId = `obs_${randomUUID()}`;
    studioDb.db
      .prepare(
        `INSERT INTO observability_events (
          id, space_id, project_id, source, severity, fingerprint, occurrence_count,
          linked_milestone_id, linked_commit_sha, readonly_diagnosis,
          suggested_decision_brief_id, status, first_seen_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 'open', ?, ?)`,
      )
      .run(
        eventId,
        input.spaceId,
        input.projectId,
        input.source,
        input.severity,
        input.fingerprint,
        input.linkedMilestoneId ?? null,
        input.linkedCommitSha ?? null,
        input.readonlyDiagnosis,
        suggestedBriefId,
        now,
        now,
      );

    const inserted = studioDb.db
      .prepare("SELECT * FROM observability_events WHERE space_id = ? AND id = ?")
      .get(input.spaceId, eventId) as unknown as RawObsRow;
    return { deduplicated: false, event: mapObs(inserted) };
  });
}

/**
 * Escalation and recovery threshold tracker (#12):
 * alerts only when consecutive failures reach `failure_threshold`,
 * and emits a single recovery notification only when a previously active alert recovers.
 */
export function recordScheduleRunOutcome(
  studioDb: StudioDatabase,
  params: { spaceId: string; scheduleId: string; succeeded: boolean; nowIso?: string },
): { notification: "none" | "escalate" | "recovered"; consecutiveFailures: number } {
  assertSpaceOperational(studioDb, params.spaceId);
  const now = params.nowIso ?? new Date().toISOString();

  return studioDb.transaction(() => {
    const row = studioDb.db
      .prepare(
        `SELECT failure_threshold, consecutive_failures, alert_active
         FROM studio_schedules
         WHERE space_id = ? AND id = ?`,
      )
      .get(params.spaceId, params.scheduleId) as
      | { failure_threshold: number; consecutive_failures: number; alert_active: number }
      | undefined;

    if (!row) {
      throw new Error(`SCHEDULE_NOT_FOUND:${params.spaceId}:${params.scheduleId}`);
    }

    if (params.succeeded) {
      const wasActive = row.alert_active === 1;
      studioDb.db
        .prepare(
          `UPDATE studio_schedules
           SET consecutive_failures = 0, alert_active = 0, last_status = 'ok', last_run_at = ?
           WHERE space_id = ? AND id = ?`,
        )
        .run(now, params.spaceId, params.scheduleId);
      return { notification: wasActive ? "recovered" : "none", consecutiveFailures: 0 };
    }

    const nextFailures = row.consecutive_failures + 1;
    const shouldEscalate = nextFailures >= row.failure_threshold && row.alert_active === 0;
    const nextAlertActive = row.alert_active === 1 || shouldEscalate ? 1 : 0;

    studioDb.db
      .prepare(
        `UPDATE studio_schedules
         SET consecutive_failures = ?, alert_active = ?, last_status = 'failed', last_run_at = ?
         WHERE space_id = ? AND id = ?`,
      )
      .run(nextFailures, nextAlertActive, now, params.spaceId, params.scheduleId);

    return {
      notification: shouldEscalate ? "escalate" : "none",
      consecutiveFailures: nextFailures,
    };
  });
}
