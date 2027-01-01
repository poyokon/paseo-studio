import { computeCandidateManifestHash, type VerificationOutcome } from "../../shared/studio";
import type { StudioDatabase } from "../db/client";

export interface RecordVerificationArtifactInput {
  id: string;
  spaceId: string;
  runId: string;
  executionBaselineRevisionId: string;
  commitShaByRepo: Record<string, string>;
  kind: string;
  outcome: VerificationOutcome;
  exitCode: number | null;
  executedTestCount: number;
  assertionDelta: number;
  durationMs: number;
  rawLogHash: string;
  evidenceSummary: string;
  createdAt?: string;
}

/**
 * Single-writer isolated runner gateway for `verification_artifacts`.
 * Guardrail #2 ensures only modules under `server/qa/` may write verification evidence.
 */
export function recordTrustedVerificationArtifact(
  studioDb: StudioDatabase,
  input: RecordVerificationArtifactInput,
): { id: string; candidateManifestHash: string } {
  studioDb.assertSpaceWriteAuthority(input.spaceId);
  const candidateManifestHash = computeCandidateManifestHash(input.commitShaByRepo);

  studioDb.db
    .prepare(
      `INSERT INTO verification_artifacts (
        id, space_id, run_id, execution_baseline_revision_id,
        commit_sha_by_repo_json, candidate_manifest_hash, kind, outcome,
        exit_code, executed_test_count, assertion_delta, duration_ms,
        raw_log_hash, evidence_summary, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.spaceId,
      input.runId,
      input.executionBaselineRevisionId,
      JSON.stringify(input.commitShaByRepo),
      candidateManifestHash,
      input.kind,
      input.outcome,
      input.exitCode,
      input.executedTestCount,
      input.assertionDelta,
      input.durationMs,
      input.rawLogHash,
      input.evidenceSummary,
      input.createdAt ?? new Date().toISOString(),
    );

  return { id: input.id, candidateManifestHash };
}
