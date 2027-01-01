import { describe, expect, it } from "vitest";
import { createAuthorizationGrant } from "../auth/grants";
import { StudioDatabase } from "../db/client";
import {
  createMilestoneDecisionBrief,
  executeAuthorizedDelivery,
  isPreviewFresh,
  registerMilestonePreview,
} from "../delivery/preview-and-release";
import {
  createDraftDocumentVersion,
  createProject,
  freezeProjectRevision,
} from "../projects/service";
import { runCandidateDeterministicGate } from "../qa/gates";
import { createSpace } from "../spaces/service";
import {
  detectStalledMilestones,
  evaluateOrchestratorDeferAllowed,
  mergeIssueWithSerialRebase,
  recordIssueRework,
  selectReadyIssues,
  shouldEscalateSpecConflict,
  startMilestoneExecution,
} from "./factory";
import { approveDecisionBrief, claimExecutionRun } from "./idempotency";

describe("M3a: Core Autonomous Factory Loop, Deterministic QA Gates, Preview, and Four-Layer Decision Delivery", () => {
  it("runs the full Solo Autonomous loop: DAG scheduling -> assertion gate -> serial rebase -> multi-repo preview -> host-verified brief -> approval -> multi-repo delivery", async () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      createSpace(studioDb, {
        id: "space-1",
        slug: "space-1",
        name: "Solo Space",
        isolationMode: "logical",
        defaultProfile: "solo_autonomous",
      });
      createAuthorizationGrant(studioDb, {
        id: "grant-1",
        spaceId: "space-1",
        principalId: "user-1",
        resourceRef: "proj-1",
        actions: ["deliver"],
        authVersion: 1,
        expiresAt: "2027-02-01T00:00:00.000Z",
      });
      createProject(studioDb, { id: "proj-1", spaceId: "space-1", title: "Studio MVP" });
      createDraftDocumentVersion(studioDb, {
        id: "doc-1",
        spaceId: "space-1",
        projectId: "proj-1",
        kind: "architecture",
        content: "# Spec",
      });

      freezeProjectRevision(studioDb, {
        revisionId: "rev-1",
        spaceId: "space-1",
        projectId: "proj-1",
        revisionKind: "initial",
        taskTree: [
          {
            id: "ms-1",
            seq: 1,
            title: "Core Loop",
            dependsOnMilestoneIds: [],
            acceptanceCriteria: ["Deterministic tests pass"],
            issues: [
              { id: "iss-1", title: "Core module", dependsOnIssueIds: [] },
              { id: "iss-2", title: "API binding", dependsOnIssueIds: ["iss-1"] },
            ],
          },
        ],
        frozenBy: "user-1",
        nowIso: "2027-01-01T10:00:00.000Z",
      });

      startMilestoneExecution(studioDb, {
        spaceId: "space-1",
        projectId: "proj-1",
        milestoneId: "ms-1",
        nowIso: "2027-01-01T10:00:00.000Z",
      });

      // Only iss-1 is ready initially because iss-2 depends on iss-1.
      expect(
        selectReadyIssues(studioDb, { spaceId: "space-1", projectId: "proj-1", milestoneId: "ms-1" }),
      ).toEqual(["iss-1"]);

      const manifest = { "repo-core": "111aaaa", "repo-web": "222bbbb" };
      const claimed = claimExecutionRun(studioDb, {
        id: "run-1",
        spaceId: "space-1",
        projectId: "proj-1",
        milestoneId: "ms-1",
        issueId: "iss-1",
        executionBaselineRevisionId: "rev-1",
        stage: "verify",
        targetKey: "iss-1",
        attemptNo: 1,
        requestId: "req-1",
        commitShaByRepo: manifest,
      });
      expect(claimed.outcome).toBe("claimed");

      // Silent assertion deletion MUST be blocked unless explicit Test Gardening is authorized.
      const blockedDelete = await runCandidateDeterministicGate(studioDb, {
        spaceId: "space-1",
        runId: "run-1",
        executionBaselineRevisionId: "rev-1",
        commitShaByRepo: manifest,
        executeArchLint: () => ({
          passed: true,
          exitCode: 0,
          executedTestCount: 5,
          assertionDelta: 0,
          durationMs: 12,
          rawLog: "lint ok",
          summary: "5 guardrails passed",
        }),
        executeIntegrationTests: () => ({
          passed: true,
          exitCode: 0,
          executedTestCount: 8,
          assertionDelta: -3,
          durationMs: 210,
          rawLog: "tests ok",
          summary: "8 tests passed",
        }),
      });
      expect(blockedDelete.passed).toBe(false);
      expect(blockedDelete.reason).toBe("TEST_ASSERTION_REDUCTION_BLOCKED");

      // Explicit Test Gardening authorization allows intentional pruning.
      const gardeningAllowed = await runCandidateDeterministicGate(studioDb, {
        spaceId: "space-1",
        runId: "run-1",
        executionBaselineRevisionId: "rev-1",
        commitShaByRepo: manifest,
        explicitTestGardeningAuthorized: true,
        executeArchLint: () => ({
          passed: true,
          exitCode: 0,
          executedTestCount: 5,
          assertionDelta: 0,
          durationMs: 10,
          rawLog: "lint ok",
          summary: "5 guardrails passed",
        }),
        executeIntegrationTests: () => ({
          passed: true,
          exitCode: 0,
          executedTestCount: 8,
          assertionDelta: -2,
          durationMs: 180,
          rawLog: "pruned tests ok",
          summary: "8 behavior tests passed",
        }),
      });
      expect(gardeningAllowed.passed).toBe(true);

      // Serial rebase & merge iss-1 -> now iss-2 unlocks!
      const merged1 = await mergeIssueWithSerialRebase(studioDb, {
        spaceId: "space-1",
        projectId: "proj-1",
        milestoneId: "ms-1",
        issueId: "iss-1",
        integrationBranchesByRepo: { "repo-core": "ms/1", "repo-web": "ms/1" },
        rebaseAndReverify: async () => ({ ok: true, reason: "clean" }),
      });
      expect(merged1.merged).toBe(true);
      expect(
        selectReadyIssues(studioDb, { spaceId: "space-1", projectId: "proj-1", milestoneId: "ms-1" }),
      ).toEqual(["iss-2"]);

      // Register multi-repo preview and verify freshness.
      const previewRefs = {
        "repo-core": { url: "http://127.0.0.1:41001", commitSha: "111aaaa", port: 41001, builtAt: "2027-01-01T10:15:00.000Z" },
        "repo-web": { url: "http://127.0.0.1:41002", commitSha: "222bbbb", port: 41002, builtAt: "2027-01-01T10:15:00.000Z" },
      };
      const { previewManifestHash } = registerMilestonePreview(studioDb, {
        spaceId: "space-1",
        projectId: "proj-1",
        milestoneId: "ms-1",
        previewRefsByRepo: previewRefs,
      });

      expect(
        isPreviewFresh({
          previewRefsByRepo: previewRefs,
          expectedCommitShaByRepo: manifest,
          nowIso: "2027-01-01T10:20:00.000Z",
        }).fresh,
      ).toBe(true);
      expect(
        isPreviewFresh({
          previewRefsByRepo: previewRefs,
          expectedCommitShaByRepo: { "repo-core": "111aaaa", "repo-web": "999zzzz" },
          nowIso: "2027-01-01T10:20:00.000Z",
        }),
      ).toEqual({ fresh: false, reason: "PREVIEW_COMMIT_STALE" });

      // Build host-verified Four-Layer Decision Brief (reflects real failed artifact from earlier too).
      const brief = createMilestoneDecisionBrief(studioDb, {
        briefId: "brief-m1",
        spaceId: "space-1",
        projectId: "proj-1",
        milestoneId: "ms-1",
        authorityUserId: "user-1",
        targetOutcome: "Deliver M1 Core Loop",
        mechanismSummary: "SQLite + deterministic runner",
        costAndTradeoffs: ["Single writer host"],
        affectedModules: ["server/orchestration", "server/qa"],
        verifiedFacts: ["Guardrails and integration suite passed"],
      });
      expect(brief.candidateManifestHash).toBe(previewManifestHash);
      expect(brief.payload.observedBehavior.hostVerifiedMetrics.passedCount).toBe(3);
      expect(brief.payload.observedBehavior.hostVerifiedMetrics.failedCount).toBe(1);

      // Approve pending -> decided (ship) and execute multi-repo delivery.
      const approval = approveDecisionBrief(studioDb, {
        spaceId: "space-1",
        briefId: "brief-m1",
        expectedBaselineRevisionId: "rev-1",
        expectedPreviewManifestHash: previewManifestHash,
        verdict: "ship",
        decidedBy: "user-1",
      });
      expect(approval.approved).toBe(true);

      const deliverRun = claimExecutionRun(studioDb, {
        id: "run-deliver",
        spaceId: "space-1",
        projectId: "proj-1",
        milestoneId: "ms-1",
        executionBaselineRevisionId: "rev-1",
        stage: "delivery",
        targetKey: "ms-1-release",
        attemptNo: 1,
        requestId: "req-deliver",
        commitShaByRepo: manifest,
      });
      expect(deliverRun.outcome).toBe("claimed");

      const executedKeys: string[] = [];
      const delivery = await executeAuthorizedDelivery(studioDb, {
        spaceId: "space-1",
        projectId: "proj-1",
        milestoneId: "ms-1",
        briefId: "brief-m1",
        runId: "run-deliver",
        expectedFencingToken: 1,
        expectedCandidateManifestHash: previewManifestHash,
        principalId: "user-1",
        repoTargets: [
          { repoBindingId: "repo-core", adapter: "github_pr" },
          { repoBindingId: "repo-web", adapter: "github_pr" },
        ],
        executeAdapter: async ({ externalActionKey }) => {
          executedKeys.push(externalActionKey);
          return "ok";
        },
        nowIso: "2027-01-01T10:25:00.000Z",
      });

      expect(delivery.delivered).toBe(true);
      // Multi-repo targets MUST produce distinct externalActionKeys (no collision!).
      expect(new Set(executedKeys).size).toBe(2);
    } finally {
      studioDb.close();
    }
  });

  it("enforces ADR-012 anti-runaway rules: Milestone rework cap, 30-min heartbeat watchdog, no silent defer of critical failures, and objective spec_conflict threshold", () => {
    expect(evaluateOrchestratorDeferAllowed("security").allowed).toBe(false);
    expect(evaluateOrchestratorDeferAllowed("data_integrity").allowed).toBe(false);
    expect(evaluateOrchestratorDeferAllowed("frozen_acceptance").allowed).toBe(false);
    expect(evaluateOrchestratorDeferAllowed("ux_polish").allowed).toBe(true);

    expect(
      shouldEscalateSpecConflict({
        violatesFrozenConstraint: false,
        changesExternalContract: false,
        exceedsCostThreshold: false,
      }).escalate,
    ).toBe(false);
    expect(
      shouldEscalateSpecConflict({
        violatesFrozenConstraint: true,
        changesExternalContract: false,
        exceedsCostThreshold: false,
      }).escalate,
    ).toBe(true);

    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      createSpace(studioDb, {
        id: "space-1",
        slug: "space-1",
        name: "Solo Space",
        isolationMode: "logical",
        defaultProfile: "solo_autonomous",
        quota: { maxIssueAttempts: 5, maxMilestoneRework: 3 },
      });
      createProject(studioDb, { id: "proj-1", spaceId: "space-1", title: "PingPong" });
      createDraftDocumentVersion(studioDb, {
        id: "doc-1",
        spaceId: "space-1",
        projectId: "proj-1",
        kind: "overview",
        content: "Spec",
      });
      freezeProjectRevision(studioDb, {
        revisionId: "rev-1",
        spaceId: "space-1",
        projectId: "proj-1",
        revisionKind: "initial",
        taskTree: [
          {
            id: "ms-1",
            seq: 1,
            title: "M1",
            dependsOnMilestoneIds: [],
            acceptanceCriteria: ["Done"],
            issues: [
              { id: "iss-a", title: "A", dependsOnIssueIds: [], maxAttempts: 5 },
              { id: "iss-b", title: "B", dependsOnIssueIds: [], maxAttempts: 5 },
            ],
          },
        ],
        frozenBy: "user-1",
        nowIso: "2027-01-01T10:00:00.000Z",
      });

      startMilestoneExecution(studioDb, {
        spaceId: "space-1",
        projectId: "proj-1",
        milestoneId: "ms-1",
        nowIso: "2027-01-01T10:00:00.000Z",
      });

      // 30-minute heartbeat watchdog detects stalled milestone at 10:35.
      const stalled = detectStalledMilestones(studioDb, {
        spaceId: "space-1",
        nowIso: "2027-01-01T10:35:00.000Z",
      });
      expect(stalled).toHaveLength(1);
      expect(stalled[0]?.stalledMinutes).toBe(35);

      // Alternating ping-pong reworks between iss-a and iss-b hit Milestone cap (3) even though neither hits per-issue cap (5).
      const r1 = recordIssueRework(studioDb, { spaceId: "space-1", projectId: "proj-1", milestoneId: "ms-1", issueId: "iss-a" });
      const r2 = recordIssueRework(studioDb, { spaceId: "space-1", projectId: "proj-1", milestoneId: "ms-1", issueId: "iss-b" });
      const r3 = recordIssueRework(studioDb, { spaceId: "space-1", projectId: "proj-1", milestoneId: "ms-1", issueId: "iss-a" });
      expect(r1.escalated).toBe(false);
      expect(r2.escalated).toBe(false);
      expect(r3.escalated).toBe(true);
      expect(r3.escalationReason).toBe("MILESTONE_MAX_REWORK_REACHED");
    } finally {
      studioDb.close();
    }
  });
});
