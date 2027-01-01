import { randomUUID } from "node:crypto";
import { sha256Hex } from "../../shared/hash";
import { computeCandidateManifestHash } from "../../shared/studio";
import type { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";
import { recordTrustedVerificationArtifact } from "./runner";

export type ExploratoryAdapterKind =
  | "web_browser"
  | "api_cli"
  | "mobile_simulator"
  | "desktop_app";

export interface ExploratoryBudget {
  maxSteps: number;
  maxDurationMs: number;
  maxTokens: number;
}

export interface ExploratoryFinding {
  id: string;
  severity: "blocker" | "major" | "minor";
  summary: string;
  impactTarget: string;
  consoleErrors: string[];
  screenshotRef?: string;
}

/**
 * Extensible adapter interface (ADR-007):
 * Phase 1 covers `web_browser` (Paseo built-in browser + Docker preview) and `api_cli`,
 * while preserving the exact interface for future `mobile_simulator` and `desktop_app` adapters.
 */
export interface ExploratoryQaAdapter {
  readonly kind: ExploratoryAdapterKind;
  isConnected(): Promise<boolean> | boolean;
  confirmSessionIsolated(): Promise<boolean> | boolean;
  resetSandboxAndSession(): Promise<void> | void;
  explore(params: {
    diffSummary: string;
    budget: ExploratoryBudget;
  }): Promise<{
    stepsExecuted: number;
    tokensUsed: number;
    durationMs: number;
    findings: ExploratoryFinding[];
    rawLog: string;
  }>;
  reproduceFinding(finding: ExploratoryFinding): Promise<boolean> | boolean;
}

export interface ExploratoryQaResult {
  outcome: "passed" | "failed" | "unverified";
  reason: string;
  artifactId: string;
  confirmedBlockers: ExploratoryFinding[];
  flakyIgnored: ExploratoryFinding[];
}

/**
 * Runs non-deterministic Exploratory E2E QA under strict ADR-011 boundaries:
 * - If host browser is disconnected OR session/cookie isolation cannot be confirmed ->
 *   skips exploration and records `outcome = 'unverified'` (never stalls, never fakes pass).
 * - Always resets sandbox & browser session before exploring.
 * - Requires second reproduction (`reproduceFinding === true`) before treating any finding as blocking.
 */
export async function runExploratoryQa(
  studioDb: StudioDatabase,
  params: {
    spaceId: string;
    runId: string;
    executionBaselineRevisionId: string;
    commitShaByRepo: Record<string, string>;
    diffSummary: string;
    budget?: Partial<ExploratoryBudget>;
    adapter: ExploratoryQaAdapter;
  },
): Promise<ExploratoryQaResult> {
  assertSpaceOperational(studioDb, params.spaceId);

  const budget: ExploratoryBudget = {
    maxSteps: params.budget?.maxSteps ?? 40,
    maxDurationMs: params.budget?.maxDurationMs ?? 120_000,
    maxTokens: params.budget?.maxTokens ?? 100_000,
  };

  const connected = await params.adapter.isConnected();
  if (!connected) {
    const art = recordTrustedVerificationArtifact(studioDb, {
      id: `art_e2e_${randomUUID()}`,
      spaceId: params.spaceId,
      runId: params.runId,
      executionBaselineRevisionId: params.executionBaselineRevisionId,
      commitShaByRepo: params.commitShaByRepo,
      kind: "exploratory_e2e",
      outcome: "unverified",
      exitCode: null,
      executedTestCount: 0,
      assertionDelta: 0,
      durationMs: 0,
      rawLogHash: sha256Hex("adapter disconnected"),
      evidenceSummary: `Exploratory QA (${params.adapter.kind}) skipped: host disconnected`,
    });
    return {
      outcome: "unverified",
      reason: "ADAPTER_DISCONNECTED",
      artifactId: art.id,
      confirmedBlockers: [],
      flakyIgnored: [],
    };
  }

  const isolated = await params.adapter.confirmSessionIsolated();
  if (!isolated) {
    const art = recordTrustedVerificationArtifact(studioDb, {
      id: `art_e2e_${randomUUID()}`,
      spaceId: params.spaceId,
      runId: params.runId,
      executionBaselineRevisionId: params.executionBaselineRevisionId,
      commitShaByRepo: params.commitShaByRepo,
      kind: "exploratory_e2e",
      outcome: "unverified",
      exitCode: null,
      executedTestCount: 0,
      assertionDelta: 0,
      durationMs: 0,
      rawLogHash: sha256Hex("session isolation unconfirmed"),
      evidenceSummary: `Exploratory QA (${params.adapter.kind}) skipped: session/cookie isolation unconfirmed`,
    });
    return {
      outcome: "unverified",
      reason: "SESSION_ISOLATION_UNCONFIRMED",
      artifactId: art.id,
      confirmedBlockers: [],
      flakyIgnored: [],
    };
  }

  await params.adapter.resetSandboxAndSession();
  const report = await params.adapter.explore({
    diffSummary: params.diffSummary,
    budget,
  });

  const confirmedBlockers: ExploratoryFinding[] = [];
  const flakyIgnored: ExploratoryFinding[] = [];

  for (const finding of report.findings) {
    const reproduced = await params.adapter.reproduceFinding(finding);
    if (reproduced && finding.severity === "blocker") {
      confirmedBlockers.push(finding);
    } else if (!reproduced) {
      flakyIgnored.push(finding);
    }
  }

  const outcome: "passed" | "failed" = confirmedBlockers.length > 0 ? "failed" : "passed";
  const art = recordTrustedVerificationArtifact(studioDb, {
    id: `art_e2e_${randomUUID()}`,
    spaceId: params.spaceId,
    runId: params.runId,
    executionBaselineRevisionId: params.executionBaselineRevisionId,
    commitShaByRepo: params.commitShaByRepo,
    kind: "exploratory_e2e",
    outcome,
    exitCode: outcome === "passed" ? 0 : 1,
    executedTestCount: report.stepsExecuted,
    assertionDelta: 0,
    durationMs: report.durationMs,
    rawLogHash: sha256Hex(report.rawLog),
    evidenceSummary:
      outcome === "passed"
        ? `Exploratory QA passed (${report.stepsExecuted} steps, ${flakyIgnored.length} non-repro skipped)`
        : `Exploratory QA found ${confirmedBlockers.length} reproduced blocker(s)`,
  });

  return {
    outcome,
    reason: outcome === "passed" ? "EXPLORATORY_QA_PASSED" : "CONFIRMED_BLOCKERS_FOUND",
    artifactId: art.id,
    confirmedBlockers,
    flakyIgnored,
  };
}

/**
 * Post-merge Live Staging QA (ADR-014):
 * runs against live staging after merge; if reproduced blockers are found, drafts a
 * pending Revert Decision Brief into the Decision Inbox WITHOUT auto-reverting or auto-merging.
 */
export async function runPostMergeStagingQa(
  studioDb: StudioDatabase,
  params: {
    spaceId: string;
    projectId: string;
    milestoneId: string;
    runId: string;
    executionBaselineRevisionId: string;
    commitShaByRepo: Record<string, string>;
    authorityUserId: string;
    diffSummary: string;
    adapter: ExploratoryQaAdapter;
    nowIso?: string;
  },
): Promise<{
  qaResult: ExploratoryQaResult;
  revertDraftBriefId: string | null;
}> {
  const qaResult = await runExploratoryQa(studioDb, {
    spaceId: params.spaceId,
    runId: params.runId,
    executionBaselineRevisionId: params.executionBaselineRevisionId,
    commitShaByRepo: params.commitShaByRepo,
    diffSummary: params.diffSummary,
    adapter: params.adapter,
  });

  if (qaResult.outcome !== "failed") {
    return { qaResult, revertDraftBriefId: null };
  }

  const revertDraftBriefId = `brief_revert_${randomUUID()}`;
  const manifestHash = computeCandidateManifestHash(params.commitShaByRepo);
  const now = params.nowIso ?? new Date().toISOString();

  const payload = {
    requirements: {
      targetOutcome: `Staging rollback proposal for milestone ${params.milestoneId}`,
      executionBaselineRevisionId: params.executionBaselineRevisionId,
      authorityLabel: params.authorityUserId,
    },
    solutionAndCost: {
      mechanismSummary: "Open clean revert PR before staging promotes to production",
      costAndTradeoffs: ["Requires explicit human approval; never auto-reverted"],
    },
    observedBehavior: {
      evidenceArtifactId: qaResult.artifactId,
      confirmedBlockers: qaResult.confirmedBlockers,
    },
    verdictAndActions: {
      recommendedVerdict: "fix_now",
      proposedRevertCommitManifest: params.commitShaByRepo,
    },
  };

  studioDb.db
    .prepare(
      `INSERT INTO decision_briefs (
        id, space_id, project_id, milestone_id, execution_baseline_revision_id,
        candidate_manifest_hash, trigger, authority_user_id, status, payload_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'staging_revert_draft', ?, 'pending', ?, ?)`,
    )
    .run(
      revertDraftBriefId,
      params.spaceId,
      params.projectId,
      params.milestoneId,
      params.executionBaselineRevisionId,
      manifestHash,
      params.authorityUserId,
      JSON.stringify(payload),
      now,
    );

  return { qaResult, revertDraftBriefId };
}
