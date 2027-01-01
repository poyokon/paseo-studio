import {
  buildExternalActionKey,
  computeCandidateManifestHash,
  type DecisionVerdict,
} from "../../shared/studio";
import type { StudioDatabase } from "../db/client";
import {
  checkDeliveryPreconditions,
  transitionExecutionRun,
} from "../orchestration/idempotency";
import type { DeliveryAdapterKind } from "../projects/service";
import { assertSpaceOperational } from "../spaces/service";

export interface PreviewEntry {
  url: string;
  commitSha: string;
  port: number;
  builtAt: string;
}

export interface HostVerifiedArtifactMetrics {
  passedCount: number;
  failedCount: number;
  unverifiedCount: number;
  totalExecutedTests: number;
  totalDurationMs: number;
  artifactIds: string[];
}

export interface FourLayerDecisionBriefPayload {
  requirements: {
    targetOutcome: string;
    executionBaselineRevisionId: string;
    latestRevisionId: string;
    aligned: boolean;
    authorityLabel: string;
  };
  solutionAndCost: {
    mechanismSummary: string;
    costAndTradeoffs: string[];
    affectedModules: string[];
  };
  observedBehavior: {
    hostVerifiedMetrics: HostVerifiedArtifactMetrics;
    verifiedFacts: string[];
    realIssues: Array<{
      id: string;
      severity: "blocker" | "major" | "minor";
      summary: string;
      impactTarget: string;
      evidenceArtifactId: string;
      reproducedTwice?: boolean;
    }>;
    previewRefsByRepo: Record<string, PreviewEntry>;
    previewManifestHash: string;
  };
  verdictAndActions: {
    recommendedVerdict: DecisionVerdict;
    lintGraduationSuggestions: string[];
  };
}

/**
 * Registers multi-repo Milestone preview references and computes the unified `previewManifestHash`.
 */
export function registerMilestonePreview(
  studioDb: StudioDatabase,
  params: {
    spaceId: string;
    projectId: string;
    milestoneId: string;
    previewRefsByRepo: Record<string, PreviewEntry>;
    nowIso?: string;
  },
): { previewManifestHash: string } {
  assertSpaceOperational(studioDb, params.spaceId);
  const commitShaByRepo: Record<string, string> = {};
  for (const [repoId, entry] of Object.entries(params.previewRefsByRepo)) {
    commitShaByRepo[repoId] = entry.commitSha;
  }
  const previewManifestHash = computeCandidateManifestHash(commitShaByRepo);
  const now = params.nowIso ?? new Date().toISOString();

  studioDb.db
    .prepare(
      `UPDATE milestones
       SET preview_refs_json = ?, preview_manifest_hash = ?, last_progress_at = ?
       WHERE space_id = ? AND project_id = ? AND id = ?`,
    )
    .run(
      JSON.stringify(params.previewRefsByRepo),
      previewManifestHash,
      now,
      params.spaceId,
      params.projectId,
      params.milestoneId,
    );

  return { previewManifestHash };
}

export function isPreviewFresh(params: {
  previewRefsByRepo: Record<string, PreviewEntry>;
  expectedCommitShaByRepo: Record<string, string>;
  maxAgeMinutes?: number;
  nowIso?: string;
}): { fresh: boolean; reason: string } {
  const actualCommits: Record<string, string> = {};
  for (const [repoId, entry] of Object.entries(params.previewRefsByRepo)) {
    actualCommits[repoId] = entry.commitSha;
  }
  if (Object.keys(actualCommits).length === 0) {
    return { fresh: false, reason: "PREVIEW_EMPTY" };
  }
  const actualHash = computeCandidateManifestHash(actualCommits);
  const expectedHash = computeCandidateManifestHash(params.expectedCommitShaByRepo);
  if (actualHash !== expectedHash) {
    return { fresh: false, reason: "PREVIEW_COMMIT_STALE" };
  }

  const maxAgeMs = (params.maxAgeMinutes ?? 120) * 60_000;
  const nowMs = Date.parse(params.nowIso ?? new Date().toISOString());
  for (const entry of Object.values(params.previewRefsByRepo)) {
    if (nowMs - Date.parse(entry.builtAt) > maxAgeMs) {
      return { fresh: false, reason: "PREVIEW_EXPIRED" };
    }
  }
  return { fresh: true, reason: "PREVIEW_FRESH" };
}

/**
 * Assembles a Four-Layer Decision Brief for a Milestone by reading host-trusted
 * `verification_artifacts` directly from SQLite (Agents cannot forge pass metrics).
 */
export function createMilestoneDecisionBrief(
  studioDb: StudioDatabase,
  params: {
    briefId: string;
    spaceId: string;
    projectId: string;
    milestoneId: string;
    authorityUserId: string;
    targetOutcome: string;
    mechanismSummary: string;
    costAndTradeoffs: string[];
    affectedModules: string[];
    verifiedFacts: string[];
    realIssues?: FourLayerDecisionBriefPayload["observedBehavior"]["realIssues"];
    lintGraduationSuggestions?: string[];
    nowIso?: string;
  },
): { briefId: string; candidateManifestHash: string; payload: FourLayerDecisionBriefPayload } {
  assertSpaceOperational(studioDb, params.spaceId);
  const now = params.nowIso ?? new Date().toISOString();

  return studioDb.transaction(() => {
    const project = studioDb.db
      .prepare(
        `SELECT latest_revision_id, execution_baseline_revision_id
         FROM projects
         WHERE space_id = ? AND id = ?`,
      )
      .get(params.spaceId, params.projectId) as
      | { latest_revision_id: string | null; execution_baseline_revision_id: string | null }
      | undefined;

    const milestone = studioDb.db
      .prepare(
        `SELECT status, preview_refs_json, preview_manifest_hash
         FROM milestones
         WHERE space_id = ? AND project_id = ? AND id = ?`,
      )
      .get(params.spaceId, params.projectId, params.milestoneId) as
      | { status: string; preview_refs_json: string; preview_manifest_hash: string | null }
      | undefined;

    if (!project?.execution_baseline_revision_id || !milestone?.preview_manifest_hash) {
      throw new Error("BASELINE_OR_PREVIEW_MISSING_FOR_BRIEF");
    }
    if (milestone.status === "paused" || milestone.status === "delivered") {
      throw new Error(`MILESTONE_NOT_ELIGIBLE_FOR_BRIEF:${milestone.status}`);
    }

    const artifacts = studioDb.db
      .prepare(
        `SELECT id, outcome, executed_test_count, duration_ms
         FROM verification_artifacts
         WHERE space_id = ?
           AND execution_baseline_revision_id = ?
           AND candidate_manifest_hash = ?`,
      )
      .all(
        params.spaceId,
        project.execution_baseline_revision_id,
        milestone.preview_manifest_hash,
      ) as Array<{
      id: string;
      outcome: "passed" | "failed" | "unverified";
      executed_test_count: number;
      duration_ms: number;
    }>;

    const hostVerifiedMetrics: HostVerifiedArtifactMetrics = {
      passedCount: artifacts.filter((a) => a.outcome === "passed").length,
      failedCount: artifacts.filter((a) => a.outcome === "failed").length,
      unverifiedCount: artifacts.filter((a) => a.outcome === "unverified").length,
      totalExecutedTests: artifacts.reduce((sum, a) => sum + Number(a.executed_test_count), 0),
      totalDurationMs: artifacts.reduce((sum, a) => sum + Number(a.duration_ms), 0),
      artifactIds: artifacts.map((a) => a.id),
    };

    const realIssues = params.realIssues ?? [];
    const hasVerifiedPass = hostVerifiedMetrics.passedCount > 0;
    const hasBlocker =
      hostVerifiedMetrics.failedCount > 0 || realIssues.some((i) => i.severity === "blocker");
    const recommendedVerdict: DecisionVerdict = hasBlocker
      ? "fix_now"
      : hasVerifiedPass
        ? "ship"
        : "ask";

    const payload: FourLayerDecisionBriefPayload = {
      requirements: {
        targetOutcome: params.targetOutcome,
        executionBaselineRevisionId: project.execution_baseline_revision_id,
        latestRevisionId: project.latest_revision_id ?? project.execution_baseline_revision_id,
        aligned: !hasBlocker && hasVerifiedPass,
        authorityLabel: params.authorityUserId,
      },
      solutionAndCost: {
        mechanismSummary: params.mechanismSummary,
        costAndTradeoffs: params.costAndTradeoffs,
        affectedModules: params.affectedModules,
      },
      observedBehavior: {
        hostVerifiedMetrics,
        verifiedFacts: params.verifiedFacts,
        realIssues,
        previewRefsByRepo: JSON.parse(milestone.preview_refs_json) as Record<string, PreviewEntry>,
        previewManifestHash: milestone.preview_manifest_hash,
      },
      verdictAndActions: {
        recommendedVerdict,
        lintGraduationSuggestions: params.lintGraduationSuggestions ?? [],
      },
    };

    studioDb.db
      .prepare(
        `INSERT INTO decision_briefs (
          id, space_id, project_id, milestone_id, execution_baseline_revision_id,
          candidate_manifest_hash, trigger, authority_user_id, status, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'milestone_delivery', ?, 'pending', ?, ?)`,
      )
      .run(
        params.briefId,
        params.spaceId,
        params.projectId,
        params.milestoneId,
        project.execution_baseline_revision_id,
        milestone.preview_manifest_hash,
        params.authorityUserId,
        JSON.stringify(payload),
        now,
      );

    studioDb.db
      .prepare(
        `UPDATE milestones
         SET status = 'awaiting_decision', last_progress_at = ?
         WHERE space_id = ? AND id = ?`,
      )
      .run(now, params.spaceId, params.milestoneId);

    return {
      briefId: params.briefId,
      candidateManifestHash: milestone.preview_manifest_hash,
      payload,
    };
  });
}

export interface DeliveryExecutionResult {
  delivered: boolean;
  reason: string;
  externalActionKeysByRepo: Record<string, string>;
}

/**
 * Executes an authorized multi-repo Milestone delivery after re-verifying `decided + ship`,
 * current execution baseline, multi-repo `candidateManifestHash`, `fencingToken`, and live grant.
 */
export async function executeAuthorizedDelivery(
  studioDb: StudioDatabase,
  params: {
    spaceId: string;
    projectId: string;
    milestoneId: string;
    briefId: string;
    runId: string;
    expectedFencingToken: number;
    expectedCandidateManifestHash: string;
    principalId: string;
    repoTargets: Array<{ repoBindingId: string; adapter: DeliveryAdapterKind }>;
    executeAdapter: (target: {
      repoBindingId: string;
      adapter: DeliveryAdapterKind;
      externalActionKey: string;
    }) => Promise<"ok" | "unknown" | "failed">;
    nowIso?: string;
  },
): Promise<DeliveryExecutionResult> {
  const precheck = await checkDeliveryPreconditions(studioDb, {
    spaceId: params.spaceId,
    briefId: params.briefId,
    runId: params.runId,
    expectedFencingToken: params.expectedFencingToken,
    expectedCandidateManifestHash: params.expectedCandidateManifestHash,
    principalId: params.principalId,
    resourceRef: params.projectId,
    nowIso: params.nowIso,
  });

  if (!precheck.eligible) {
    return {
      delivered: false,
      reason: precheck.reason,
      externalActionKeysByRepo: {},
    };
  }

  const briefRow = studioDb.db
    .prepare("SELECT execution_baseline_revision_id FROM decision_briefs WHERE space_id = ? AND id = ?")
    .get(params.spaceId, params.briefId) as { execution_baseline_revision_id: string };

  const externalActionKeysByRepo: Record<string, string> = {};

  for (const target of params.repoTargets) {
    const actionKey = buildExternalActionKey({
      spaceId: params.spaceId,
      executionBaselineRevisionId: briefRow.execution_baseline_revision_id,
      milestoneId: params.milestoneId,
      actionType: target.adapter,
      targetKey: target.repoBindingId,
      candidateManifestHash: params.expectedCandidateManifestHash,
    });
    externalActionKeysByRepo[target.repoBindingId] = actionKey;

    // Deduplicate against prior completed/external_unknown or concurrent running runs, then persist external_action_key BEFORE adapter call.
    const dupCheck = studioDb.transaction(() => {
      const prior = studioDb.db
        .prepare(
          `SELECT id, status FROM execution_runs
           WHERE space_id = ?
             AND external_action_key = ?
             AND (
               status IN ('completed', 'external_unknown')
               OR (status = 'running' AND id != ?)
             )
           LIMIT 1`,
        )
        .get(params.spaceId, actionKey, params.runId) as { id: string; status: string } | undefined;
      if (prior) {
        return { duplicate: true, reason: `DUPLICATE_OR_UNKNOWN_EXTERNAL_ACTION:${prior.status}` };
      }
      const updated = studioDb.db
        .prepare(
          `UPDATE execution_runs
           SET external_action_key = ?
           WHERE space_id = ? AND id = ? AND fencing_token = ? AND status = 'running'`,
        )
        .run(actionKey, params.spaceId, params.runId, params.expectedFencingToken);
      if (Number(updated.changes) !== 1) {
        return { duplicate: true, reason: "RUN_STATE_CHANGED_BEFORE_EXTERNAL_ACTION" };
      }
      return { duplicate: false, reason: "RECORDED" };
    });

    if (dupCheck.duplicate) {
      return {
        delivered: false,
        reason: dupCheck.reason,
        externalActionKeysByRepo,
      };
    }

    const outcome = await params.executeAdapter({
      repoBindingId: target.repoBindingId,
      adapter: target.adapter,
      externalActionKey: actionKey,
    });

    if (outcome === "unknown") {
      transitionExecutionRun(studioDb, {
        spaceId: params.spaceId,
        runId: params.runId,
        expectedFencingToken: params.expectedFencingToken,
        nextStatus: "external_unknown",
      });
      return {
        delivered: false,
        reason: `EXTERNAL_OUTCOME_UNKNOWN:${target.repoBindingId}`,
        externalActionKeysByRepo,
      };
    }

    if (outcome === "failed") {
      transitionExecutionRun(studioDb, {
        spaceId: params.spaceId,
        runId: params.runId,
        expectedFencingToken: params.expectedFencingToken,
        nextStatus: "failed",
      });
      return {
        delivered: false,
        reason: `DELIVERY_ADAPTER_FAILED:${target.repoBindingId}`,
        externalActionKeysByRepo,
      };
    }
  }

  const now = params.nowIso ?? new Date().toISOString();
  transitionExecutionRun(studioDb, {
    spaceId: params.spaceId,
    runId: params.runId,
    expectedFencingToken: params.expectedFencingToken,
    nextStatus: "completed",
    endedAt: now,
  });

  studioDb.db
    .prepare("UPDATE milestones SET status = 'delivered', last_progress_at = ? WHERE space_id = ? AND id = ?")
    .run(now, params.spaceId, params.milestoneId);

  return {
    delivered: true,
    reason: "DELIVERED",
    externalActionKeysByRepo,
  };
}
