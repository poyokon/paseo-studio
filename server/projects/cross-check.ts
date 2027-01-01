import { sha256Hex } from "../../shared/hash";
import type { DecisionVerdict } from "../../shared/studio";
import type { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";
import { listLatestProjectDocuments } from "./service";

export interface ReviewerFinding {
  id: string;
  severity: "blocker" | "major" | "minor";
  summary: string;
  impactTarget: string;
  recommendedAction: DecisionVerdict;
}

export interface CrossCheckReviewerReport {
  role: string;
  model: string;
  costAndTradeoffs: string[];
  findings: ReviewerFinding[];
}

export interface PreFreezeCrossCheckResult {
  id: string;
  dualModelVerified: boolean;
  verdict: "ready_to_freeze" | "needs_revision";
  blockerCount: number;
  fourLayerBriefPayload: {
    requirements: { targetOutcome: string; docManifestHash: string; authorityUserId: string };
    solutionAndCost: { reviewerModels: [string, string]; dualModelVerified: boolean; costAndTradeoffs: string[] };
    observedBehavior: { findings: ReviewerFinding[] };
    verdictAndActions: { recommendedVerdict: DecisionVerdict };
  };
}

/**
 * Records an independent pre-freeze dual-agent cross-check (M2-4) and synthesizes
 * a Four-Layer Decision Brief payload so humans approve mechanisms and tradeoffs before coding.
 */
export function recordPreFreezeCrossCheck(
  studioDb: StudioDatabase,
  input: {
    id: string;
    spaceId: string;
    projectId: string;
    authorityUserId: string;
    targetOutcome: string;
    reviewerA: CrossCheckReviewerReport;
    reviewerB: CrossCheckReviewerReport;
    nowIso?: string;
  },
): PreFreezeCrossCheckResult {
  assertSpaceOperational(studioDb, input.spaceId);
  const docs = listLatestProjectDocuments(studioDb, {
    spaceId: input.spaceId,
    projectId: input.projectId,
  });
  if (docs.length === 0) {
    throw new Error("NO_DOCUMENTS_FOR_CROSS_CHECK");
  }

  const docManifestHash = sha256Hex(
    JSON.stringify(docs.map((d) => [d.id, d.version, d.contentHash])),
  );
  const dualModelVerified =
    input.reviewerA.model.trim().toLowerCase() !== input.reviewerB.model.trim().toLowerCase();

  const findings = [...input.reviewerA.findings, ...input.reviewerB.findings];
  const blockerCount = findings.filter((f) => f.severity === "blocker").length;
  const hasAsk = findings.some((f) => f.recommendedAction === "ask");
  const verdict: "ready_to_freeze" | "needs_revision" =
    blockerCount > 0 || hasAsk ? "needs_revision" : "ready_to_freeze";
  const recommendedVerdict: DecisionVerdict =
    blockerCount > 0 ? "fix_now" : hasAsk ? "ask" : "ship";

  const fourLayerBriefPayload = {
    requirements: {
      targetOutcome: input.targetOutcome,
      docManifestHash,
      authorityUserId: input.authorityUserId,
    },
    solutionAndCost: {
      reviewerModels: [input.reviewerA.model, input.reviewerB.model] as [string, string],
      dualModelVerified,
      costAndTradeoffs: [
        ...input.reviewerA.costAndTradeoffs,
        ...input.reviewerB.costAndTradeoffs,
      ],
    },
    observedBehavior: { findings },
    verdictAndActions: { recommendedVerdict },
  };

  const now = input.nowIso ?? new Date().toISOString();
  studioDb.db
    .prepare(
      `INSERT INTO project_cross_checks (
        id, space_id, project_id, target_doc_manifest_hash,
        reviewer_a_model, reviewer_b_model, dual_model_verified,
        findings_json, decision_brief_id, verdict, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    )
    .run(
      input.id,
      input.spaceId,
      input.projectId,
      docManifestHash,
      input.reviewerA.model,
      input.reviewerB.model,
      dualModelVerified ? 1 : 0,
      JSON.stringify(findings),
      verdict,
      now,
    );

  return {
    id: input.id,
    dualModelVerified,
    verdict,
    blockerCount,
    fourLayerBriefPayload,
  };
}

export interface ProjectCrossCheckSummary {
  id: string;
  targetDocManifestHash: string;
  reviewerAModel: string;
  reviewerBModel: string;
  dualModelVerified: boolean;
  verdict: "ready_to_freeze" | "needs_revision";
  findings: ReviewerFinding[];
  createdAt: string;
}

export function listProjectCrossChecks(
  studioDb: StudioDatabase,
  params: { spaceId: string; projectId: string },
): ProjectCrossCheckSummary[] {
  const rows = studioDb.db
    .prepare(
      `SELECT id, target_doc_manifest_hash, reviewer_a_model, reviewer_b_model,
              dual_model_verified, findings_json, verdict, created_at
       FROM project_cross_checks
       WHERE space_id = ? AND project_id = ?
       ORDER BY created_at DESC`,
    )
    .all(params.spaceId, params.projectId) as Array<{
    id: string;
    target_doc_manifest_hash: string;
    reviewer_a_model: string;
    reviewer_b_model: string;
    dual_model_verified: number;
    findings_json: string;
    verdict: "ready_to_freeze" | "needs_revision";
    created_at: string;
  }>;

  return rows.map((row) => ({
    id: row.id,
    targetDocManifestHash: row.target_doc_manifest_hash,
    reviewerAModel: row.reviewer_a_model,
    reviewerBModel: row.reviewer_b_model,
    dualModelVerified: row.dual_model_verified === 1,
    verdict: row.verdict,
    findings: JSON.parse(row.findings_json) as ReviewerFinding[],
    createdAt: row.created_at,
  }));
}
