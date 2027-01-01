import {
  buildExternalActionKey,
  computeCandidateManifestHash,
  type DecisionVerdict,
  type ExecutionRunStatus,
} from "../../shared/studio";
import { evaluateAuthorization } from "../auth/grants";
import type { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";

export interface ExecutionRunRecord {
  id: string;
  spaceId: string;
  projectId: string;
  milestoneId: string;
  issueId: string | null;
  executionBaselineRevisionId: string;
  stage: string;
  targetKey: string;
  attemptNo: number;
  requestId: string;
  fencingToken: number;
  externalActionKey: string | null;
  commitShaByRepo: Record<string, string>;
  candidateManifestHash: string | null;
  status: ExecutionRunStatus;
  startedAt: string;
  endedAt: string | null;
}

export interface ClaimExecutionRunInput {
  id: string;
  spaceId: string;
  projectId: string;
  milestoneId: string;
  issueId?: string | null;
  executionBaselineRevisionId: string;
  stage: string;
  targetKey: string;
  attemptNo: number;
  requestId: string;
  externalActionType?: string;
  commitShaByRepo?: Record<string, string>;
  startedAt?: string;
}

export type ClaimExecutionRunResult =
  | { outcome: "claimed"; run: ExecutionRunRecord }
  | { outcome: "deduplicated"; run: ExecutionRunRecord }
  | { outcome: "blocked_external_unknown"; previousRunId: string };

interface RawRunRow {
  id: string;
  space_id: string;
  project_id: string;
  milestone_id: string;
  issue_id: string | null;
  execution_baseline_revision_id: string;
  stage: string;
  target_key: string;
  attempt_no: number;
  request_id: string;
  fencing_token: number;
  external_action_key: string | null;
  commit_sha_by_repo_json: string;
  candidate_manifest_hash: string | null;
  status: ExecutionRunStatus;
  started_at: string;
  ended_at: string | null;
}

function mapRunRow(row: RawRunRow): ExecutionRunRecord {
  return {
    id: row.id,
    spaceId: row.space_id,
    projectId: row.project_id,
    milestoneId: row.milestone_id,
    issueId: row.issue_id,
    executionBaselineRevisionId: row.execution_baseline_revision_id,
    stage: row.stage,
    targetKey: row.target_key,
    attemptNo: row.attempt_no,
    requestId: row.request_id,
    fencingToken: row.fencing_token,
    externalActionKey: row.external_action_key,
    commitShaByRepo: JSON.parse(row.commit_sha_by_repo_json) as Record<string, string>,
    candidateManifestHash: row.candidate_manifest_hash,
    status: row.status,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

/**
 * Claims an ExecutionRun atomically with business-key deduplication, monotonic fencingToken,
 * and strict blocking whenever a prior attempt is in `external_unknown`.
 */
export function claimExecutionRun(
  studioDb: StudioDatabase,
  input: ClaimExecutionRunInput,
): ClaimExecutionRunResult {
  assertSpaceOperational(studioDb, input.spaceId);

  return studioDb.transaction(() => {
    const existingByReq = studioDb.db
      .prepare("SELECT * FROM execution_runs WHERE space_id = ? AND request_id = ?")
      .get(input.spaceId, input.requestId) as RawRunRow | undefined;
    if (existingByReq) {
      return { outcome: "deduplicated", run: mapRunRow(existingByReq) };
    }

    const existingByBizKey = studioDb.db
      .prepare(
        `SELECT * FROM execution_runs
         WHERE space_id = ?
           AND execution_baseline_revision_id = ?
           AND target_key = ?
           AND stage = ?
           AND attempt_no = ?`,
      )
      .get(
        input.spaceId,
        input.executionBaselineRevisionId,
        input.targetKey,
        input.stage,
        input.attemptNo,
      ) as RawRunRow | undefined;
    if (existingByBizKey) {
      return { outcome: "deduplicated", run: mapRunRow(existingByBizKey) };
    }

    const priorUnknown = studioDb.db
      .prepare(
        `SELECT id FROM execution_runs
         WHERE space_id = ?
           AND execution_baseline_revision_id = ?
           AND target_key = ?
           AND stage = ?
           AND status = 'external_unknown'
         LIMIT 1`,
      )
      .get(
        input.spaceId,
        input.executionBaselineRevisionId,
        input.targetKey,
        input.stage,
      ) as { id: string } | undefined;

    if (priorUnknown) {
      return { outcome: "blocked_external_unknown", previousRunId: priorUnknown.id };
    }

    const maxTokenRow = studioDb.db
      .prepare(
        `SELECT COALESCE(MAX(fencing_token), 0) AS max_token
         FROM execution_runs
         WHERE space_id = ?
           AND execution_baseline_revision_id = ?
           AND target_key = ?
           AND stage = ?`,
      )
      .get(
        input.spaceId,
        input.executionBaselineRevisionId,
        input.targetKey,
        input.stage,
      ) as { max_token: number };

    const nextFencingToken = Number(maxTokenRow.max_token) + 1;
    const commitShaByRepo = input.commitShaByRepo ?? {};
    const candidateManifestHash =
      Object.keys(commitShaByRepo).length > 0
        ? computeCandidateManifestHash(commitShaByRepo)
        : null;

    const externalActionKey =
      input.externalActionType && candidateManifestHash
        ? buildExternalActionKey({
            spaceId: input.spaceId,
            executionBaselineRevisionId: input.executionBaselineRevisionId,
            milestoneId: input.milestoneId,
            actionType: input.externalActionType,
            targetKey: input.targetKey,
            candidateManifestHash,
          })
        : null;

    const startedAt = input.startedAt ?? new Date().toISOString();

    studioDb.db
      .prepare(
        `INSERT INTO execution_runs (
          id, space_id, project_id, milestone_id, issue_id,
          execution_baseline_revision_id, stage, target_key, attempt_no,
          request_id, fencing_token, external_action_key,
          commit_sha_by_repo_json, candidate_manifest_hash, status, started_at, ended_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, NULL)`,
      )
      .run(
        input.id,
        input.spaceId,
        input.projectId,
        input.milestoneId,
        input.issueId ?? null,
        input.executionBaselineRevisionId,
        input.stage,
        input.targetKey,
        input.attemptNo,
        input.requestId,
        nextFencingToken,
        externalActionKey,
        JSON.stringify(commitShaByRepo),
        candidateManifestHash,
        startedAt,
      );

    const inserted = studioDb.db
      .prepare("SELECT * FROM execution_runs WHERE space_id = ? AND id = ?")
      .get(input.spaceId, input.id) as unknown as RawRunRow;
    return { outcome: "claimed", run: mapRunRow(inserted) };
  });
}

export function transitionExecutionRun(
  studioDb: StudioDatabase,
  params: {
    spaceId: string;
    runId: string;
    expectedFencingToken: number;
    nextStatus: ExecutionRunStatus;
    endedAt?: string | null;
    allowPausedSpaceForRecovery?: boolean;
  },
): { updated: boolean; reason: string } {
  if (params.allowPausedSpaceForRecovery) {
    studioDb.assertSpaceWriteAuthority(params.spaceId);
  } else {
    assertSpaceOperational(studioDb, params.spaceId);
  }

  return studioDb.transaction(() => {
    const row = studioDb.db
      .prepare("SELECT fencing_token, status FROM execution_runs WHERE space_id = ? AND id = ?")
      .get(params.spaceId, params.runId) as
      | { fencing_token: number; status: ExecutionRunStatus }
      | undefined;

    if (!row) {
      return { updated: false, reason: "RUN_NOT_FOUND" };
    }
    if (row.fencing_token !== params.expectedFencingToken) {
      return { updated: false, reason: "STALE_FENCING_TOKEN" };
    }

    const terminal =
      params.nextStatus === "completed" ||
      params.nextStatus === "failed" ||
      params.nextStatus === "aborted";
    const endedAt = terminal ? (params.endedAt ?? new Date().toISOString()) : null;

    studioDb.db
      .prepare(
        `UPDATE execution_runs
         SET status = ?, ended_at = ?
         WHERE space_id = ? AND id = ? AND fencing_token = ?`,
      )
      .run(params.nextStatus, endedAt, params.spaceId, params.runId, params.expectedFencingToken);

    return { updated: true, reason: "UPDATED" };
  });
}

export interface ApproveBriefInput {
  spaceId: string;
  briefId: string;
  expectedBaselineRevisionId: string;
  expectedPreviewManifestHash: string;
  verdict: DecisionVerdict;
  decidedBy: string;
  note?: string;
  decidedAt?: string;
}

/**
 * Approval transaction (pending -> decided) with optimistic locking against
 * project.execution_baseline_revision_id and milestone.preview_manifest_hash.
 */
export function approveDecisionBrief(
  studioDb: StudioDatabase,
  input: ApproveBriefInput,
): { approved: boolean; reason: string } {
  const space = assertSpaceOperational(studioDb, input.spaceId);
  if (
    space.authorityPolicy.approveMilestonePrincipals.length > 0 &&
    !space.authorityPolicy.approveMilestonePrincipals.includes(input.decidedBy)
  ) {
    return { approved: false, reason: "APPROVAL_AUTHORITY_DENIED" };
  }

  return studioDb.transaction(() => {
    const brief = studioDb.db
      .prepare(
        `SELECT id, project_id, milestone_id, execution_baseline_revision_id, candidate_manifest_hash, status
         FROM decision_briefs
         WHERE space_id = ? AND id = ?`,
      )
      .get(input.spaceId, input.briefId) as
      | {
          id: string;
          project_id: string;
          milestone_id: string;
          execution_baseline_revision_id: string;
          candidate_manifest_hash: string;
          status: string;
        }
      | undefined;

    if (!brief) return { approved: false, reason: "BRIEF_NOT_FOUND" };
    if (brief.status !== "pending") return { approved: false, reason: "BRIEF_NOT_PENDING" };

    const project = studioDb.db
      .prepare("SELECT execution_baseline_revision_id FROM projects WHERE space_id = ? AND id = ?")
      .get(input.spaceId, brief.project_id) as
      | { execution_baseline_revision_id: string | null }
      | undefined;

    const milestone = studioDb.db
      .prepare("SELECT preview_manifest_hash FROM milestones WHERE space_id = ? AND id = ?")
      .get(input.spaceId, brief.milestone_id) as
      | { preview_manifest_hash: string | null }
      | undefined;

    if (
      !project ||
      project.execution_baseline_revision_id !== input.expectedBaselineRevisionId ||
      brief.execution_baseline_revision_id !== input.expectedBaselineRevisionId
    ) {
      return { approved: false, reason: "BASELINE_REVISION_MISMATCH" };
    }

    if (
      !milestone ||
      milestone.preview_manifest_hash !== input.expectedPreviewManifestHash ||
      brief.candidate_manifest_hash !== input.expectedPreviewManifestHash
    ) {
      return { approved: false, reason: "PREVIEW_MANIFEST_MISMATCH" };
    }

    const decidedAt = input.decidedAt ?? new Date().toISOString();
    const userDecision = {
      verdict: input.verdict,
      note: input.note ?? "",
      decidedBy: input.decidedBy,
      decidedAt,
      lockedBaselineRevisionId: input.expectedBaselineRevisionId,
      lockedManifestHash: input.expectedPreviewManifestHash,
    };

    const result = studioDb.db
      .prepare(
        `UPDATE decision_briefs
         SET status = 'decided', user_decision_json = ?, decided_at = ?
         WHERE space_id = ? AND id = ? AND status = 'pending'`,
      )
      .run(JSON.stringify(userDecision), decidedAt, input.spaceId, input.briefId);

    if (Number(result.changes) !== 1) {
      return { approved: false, reason: "CONCURRENT_DECISION_CONFLICT" };
    }

    return { approved: true, reason: "DECIDED" };
  });
}

/**
 * Delivery gate check: requires `decided + ship`, matching current execution baseline,
 * matching multi-repo candidateManifestHash, matching fencingToken, and live AuthorizationGrant.
 */
export async function checkDeliveryPreconditions(
  studioDb: StudioDatabase,
  params: {
    spaceId: string;
    briefId: string;
    runId: string;
    expectedFencingToken: number;
    expectedCandidateManifestHash: string;
    principalId: string;
    resourceRef: string;
    nowIso?: string;
    decisionHook?: () => Promise<boolean> | boolean;
  },
): Promise<{ eligible: boolean; reason: string }> {
  let space;
  try {
    space = assertSpaceOperational(studioDb, params.spaceId);
  } catch (error) {
    return {
      eligible: false,
      reason: error instanceof Error ? error.message : "SPACE_UNAVAILABLE",
    };
  }

  if (
    space.authorityPolicy.releasePrincipals.length > 0 &&
    !space.authorityPolicy.releasePrincipals.includes(params.principalId)
  ) {
    return { eligible: false, reason: "RELEASE_AUTHORITY_DENIED" };
  }

  const auth = await evaluateAuthorization(studioDb, {
    spaceId: params.spaceId,
    principalId: params.principalId,
    resourceRef: params.resourceRef,
    action: "deliver",
    nowIso: params.nowIso,
    decisionHook: params.decisionHook,
  });
  if (!auth.allowed) {
    return { eligible: false, reason: `AUTH_DENIED:${auth.reason}` };
  }

  const brief = studioDb.db
    .prepare(
      `SELECT project_id, execution_baseline_revision_id, candidate_manifest_hash, status, user_decision_json
       FROM decision_briefs
       WHERE space_id = ? AND id = ?`,
    )
    .get(params.spaceId, params.briefId) as
    | {
        project_id: string;
        execution_baseline_revision_id: string;
        candidate_manifest_hash: string;
        status: string;
        user_decision_json: string | null;
      }
    | undefined;

  if (!brief) return { eligible: false, reason: "BRIEF_NOT_FOUND" };
  if (brief.status !== "decided") return { eligible: false, reason: "BRIEF_NOT_DECIDED" };

  const decision = brief.user_decision_json
    ? (JSON.parse(brief.user_decision_json) as { verdict?: string })
    : null;
  if (decision?.verdict !== "ship") {
    return { eligible: false, reason: "VERDICT_NOT_SHIP" };
  }

  const project = studioDb.db
    .prepare("SELECT execution_baseline_revision_id FROM projects WHERE space_id = ? AND id = ?")
    .get(params.spaceId, brief.project_id) as
    | { execution_baseline_revision_id: string | null }
    | undefined;

  if (!project || project.execution_baseline_revision_id !== brief.execution_baseline_revision_id) {
    return { eligible: false, reason: "BASELINE_DRIFTED" };
  }

  if (brief.candidate_manifest_hash !== params.expectedCandidateManifestHash) {
    return { eligible: false, reason: "MANIFEST_MISMATCH" };
  }

  const run = studioDb.db
    .prepare(
      `SELECT fencing_token, status, candidate_manifest_hash
       FROM execution_runs
       WHERE space_id = ? AND id = ?`,
    )
    .get(params.spaceId, params.runId) as
    | { fencing_token: number; status: ExecutionRunStatus; candidate_manifest_hash: string | null }
    | undefined;

  if (!run) return { eligible: false, reason: "RUN_NOT_FOUND" };
  if (run.status !== "running") return { eligible: false, reason: `RUN_NOT_RUNNING:${run.status}` };
  if (run.fencing_token !== params.expectedFencingToken) {
    return { eligible: false, reason: "STALE_FENCING_TOKEN" };
  }
  if (run.candidate_manifest_hash !== params.expectedCandidateManifestHash) {
    return { eligible: false, reason: "RUN_MANIFEST_MISMATCH" };
  }

  return { eligible: true, reason: "READY_TO_DELIVER" };
}

export interface RecoveryOutcome {
  keptRunning: string[];
  markedExternalUnknown: string[];
  markedFailed: string[];
}

/**
 * Three-state restart recovery for in-flight runs after process restart or SIGKILL.
 */
export function recoverInFlightRuns(
  studioDb: StudioDatabase,
  params: {
    spaceId: string;
    isWorkerAlive: (run: ExecutionRunRecord) => boolean;
  },
): RecoveryOutcome {
  studioDb.assertSpaceWriteAuthority(params.spaceId);
  const rows = studioDb.db
    .prepare("SELECT * FROM execution_runs WHERE space_id = ? AND status = 'running'")
    .all(params.spaceId) as unknown as RawRunRow[];

  const outcome: RecoveryOutcome = {
    keptRunning: [],
    markedExternalUnknown: [],
    markedFailed: [],
  };

  for (const row of rows) {
    const run = mapRunRow(row);
    if (params.isWorkerAlive(run)) {
      outcome.keptRunning.push(run.id);
      continue;
    }

    if (run.externalActionKey) {
      transitionExecutionRun(studioDb, {
        spaceId: params.spaceId,
        runId: run.id,
        expectedFencingToken: run.fencingToken,
        nextStatus: "external_unknown",
        allowPausedSpaceForRecovery: true,
      });
      outcome.markedExternalUnknown.push(run.id);
    } else {
      transitionExecutionRun(studioDb, {
        spaceId: params.spaceId,
        runId: run.id,
        expectedFencingToken: run.fencingToken,
        nextStatus: "failed",
        allowPausedSpaceForRecovery: true,
      });
      outcome.markedFailed.push(run.id);
    }
  }

  return outcome;
}
