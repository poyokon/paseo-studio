import { describe, expect, it } from "vitest";
import { createAuthorizationGrant, evaluateAuthorization } from "../auth/grants";
import { StudioDatabase } from "../db/client";
import {
  createMilestoneDecisionBrief,
  executeAuthorizedDelivery,
  registerMilestonePreview,
} from "../delivery/preview-and-release";
import {
  approveDecisionBrief,
  claimExecutionRun,
  transitionExecutionRun,
} from "../orchestration/idempotency";
import {
  createDraftDocumentVersion,
  createProject,
  freezeProjectRevision,
} from "../projects/service";
import { recordTrustedVerificationArtifact } from "../qa/runner";
import { createSpace, setSpacePaused } from "../spaces/service";
import { createTodo } from "../tools/personal-tools";
import { StudioRuntime } from "./lifecycle";

describe("PR #1 Review Regressions: P1 state machine, cross-space overwrite, timestamps, and authority policies", () => {
  it("compares non-UTC and invalid timestamps numerically and blocks paused-space writes (P1 #9 + #11)", async () => {
    const runtime = new StudioRuntime({ dbPath: ":memory:", hostId: "host-t" });
    try {
      const studioDb = runtime.studioDb;
      createSpace(studioDb, { id: "sp-t", slug: "sp-t", name: "Time Space", isolationMode: "logical", defaultProfile: "solo_autonomous" });

      // Non-UTC timezone offset: 2027-01-01T10:00:00+08:00 === 2027-01-01T02:00:00Z (already expired at 03:00Z!).
      createAuthorizationGrant(studioDb, {
        id: "g-tz",
        spaceId: "sp-t",
        principalId: "u1",
        resourceRef: "p1",
        actions: ["deliver"],
        authVersion: 1,
        expiresAt: "2027-01-01T10:00:00+08:00",
      });
      createAuthorizationGrant(studioDb, {
        id: "g-bad",
        spaceId: "sp-t",
        principalId: "u2",
        resourceRef: "p1",
        actions: ["deliver"],
        authVersion: 1,
        expiresAt: "not-a-timestamp",
      });

      const tzCheck = await evaluateAuthorization(studioDb, {
        spaceId: "sp-t",
        principalId: "u1",
        resourceRef: "p1",
        action: "deliver",
        nowIso: "2027-01-01T03:00:00Z",
      });
      expect(tzCheck.allowed).toBe(false);

      const badCheck = await evaluateAuthorization(studioDb, {
        spaceId: "sp-t",
        principalId: "u2",
        resourceRef: "p1",
        action: "deliver",
        nowIso: "2027-01-01T03:00:00Z",
      });
      expect(badCheck.allowed).toBe(false);

      // Paused space blocks job submission.
      createTodo(studioDb, { id: "td-1", spaceScope: "sp-t", title: "Task" });
      setSpacePaused(studioDb, { spaceId: "sp-t", paused: true });
      expect(() =>
        runtime.submitJob({ spaceId: "sp-t", requestId: "r1", kind: "k", payloadJson: "{}" }),
      ).toThrow(/SPACE_PAUSED/);
    } finally {
      runtime.close();
    }
  });

  it("forbids duplicate initial freeze, syncs normative baselines, refuses zero-artifact ship, and persists external_action_key (P1 #6 + #7 + #8 + P2 authorityPolicy)", async () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-s" });
    try {
      createSpace(studioDb, {
        id: "sp-s",
        slug: "sp-s",
        name: "State Space",
        isolationMode: "logical",
        defaultProfile: "team_governed",
        authorityPolicy: {
          approveMilestonePrincipals: ["lead-approver"],
          releasePrincipals: ["lead-releaser"],
        },
      });
      createProject(studioDb, { id: "proj-s", spaceId: "sp-s", title: "State Project" });
      createDraftDocumentVersion(studioDb, {
        id: "doc-1",
        spaceId: "sp-s",
        projectId: "proj-s",
        kind: "architecture",
        content: "v1",
      });
      freezeProjectRevision(studioDb, {
        revisionId: "rev-1",
        spaceId: "sp-s",
        projectId: "proj-s",
        revisionKind: "initial",
        taskTree: [
          {
            id: "ms-1",
            seq: 1,
            title: "M1",
            dependsOnMilestoneIds: [],
            acceptanceCriteria: ["a"],
            issues: [{ id: "iss-1", title: "I1", dependsOnIssueIds: [] }],
          },
        ],
        frozenBy: "lead",
      });

      // P1 #8: Duplicate initial freeze MUST be rejected (prevents CASCADE deletion of history).
      expect(() =>
        freezeProjectRevision(studioDb, {
          revisionId: "rev-1-dup",
          spaceId: "sp-s",
          projectId: "proj-s",
          revisionKind: "initial",
          taskTree: [
            {
              id: "ms-1",
              seq: 1,
              title: "M1",
              dependsOnMilestoneIds: [],
              acceptanceCriteria: ["a"],
              issues: [{ id: "iss-1", title: "I1", dependsOnIssueIds: [] }],
            },
          ],
          frozenBy: "lead",
        }),
      ).toThrow(/INITIAL_BASELINE_ALREADY_EXISTS/);

      // P1 #6: Zero verification artifacts MUST NOT recommend ship!
      registerMilestonePreview(studioDb, {
        spaceId: "sp-s",
        projectId: "proj-s",
        milestoneId: "ms-1",
        previewRefsByRepo: {
          "repo-1": { url: "http://127.0.0.1:42000", commitSha: "aaa111", port: 42000, builtAt: new Date().toISOString() },
        },
      });
      const zeroBrief = createMilestoneDecisionBrief(studioDb, {
        briefId: "brief-zero",
        spaceId: "sp-s",
        projectId: "proj-s",
        milestoneId: "ms-1",
        authorityUserId: "lead-approver",
        targetOutcome: "T",
        mechanismSummary: "M",
        costAndTradeoffs: [],
        affectedModules: [],
        verifiedFacts: [],
      });
      expect(zeroBrief.payload.verdictAndActions.recommendedVerdict).toBe("ask");

      // P1 #8: Normative freeze updates milestones & issues execution_baseline_revision_id.
      createDraftDocumentVersion(studioDb, { id: "doc-1", spaceId: "sp-s", projectId: "proj-s", kind: "architecture", content: "v2" });
      freezeProjectRevision(studioDb, {
        revisionId: "rev-2",
        spaceId: "sp-s",
        projectId: "proj-s",
        revisionKind: "normative",
        taskTree: [
          {
            id: "ms-1",
            seq: 1,
            title: "M1 Updated",
            dependsOnMilestoneIds: [],
            acceptanceCriteria: ["a2"],
            issues: [{ id: "iss-1", title: "I1 Updated", dependsOnIssueIds: [] }],
          },
        ],
        frozenBy: "lead",
      });
      const msSynced = studioDb.db
        .prepare("SELECT status, execution_baseline_revision_id, title FROM milestones WHERE space_id = ? AND id = ?")
        .get("sp-s", "ms-1") as { status: string; execution_baseline_revision_id: string; title: string };
      expect(msSynced).toEqual({ status: "paused", execution_baseline_revision_id: "rev-2", title: "M1 Updated" });

      // P1 #6: Refuses creating DecisionBrief on paused milestone.
      registerMilestonePreview(studioDb, {
        spaceId: "sp-s",
        projectId: "proj-s",
        milestoneId: "ms-1",
        previewRefsByRepo: {
          "repo-1": { url: "http://127.0.0.1:42001", commitSha: "bbb222", port: 42001, builtAt: new Date().toISOString() },
        },
      });
      expect(() =>
        createMilestoneDecisionBrief(studioDb, {
          briefId: "brief-paused",
          spaceId: "sp-s",
          projectId: "proj-s",
          milestoneId: "ms-1",
          authorityUserId: "lead-approver",
          targetOutcome: "T",
          mechanismSummary: "M",
          costAndTradeoffs: [],
          affectedModules: [],
          verifiedFacts: [],
        }),
      ).toThrow(/MILESTONE_NOT_ELIGIBLE_FOR_BRIEF:paused/);

      // Unpause milestone to test authorityPolicy & external_action_key persistence (P1 #7 + P2).
      studioDb.db.prepare("UPDATE milestones SET status = 'active' WHERE space_id = ? AND id = ?").run("sp-s", "ms-1");
      const claimed = claimExecutionRun(studioDb, {
        id: "run-deliv-1",
        spaceId: "sp-s",
        projectId: "proj-s",
        milestoneId: "ms-1",
        executionBaselineRevisionId: "rev-2",
        stage: "deliver",
        targetKey: "ms-1",
        attemptNo: 1,
        requestId: "req-deliv-1",
        commitShaByRepo: { "repo-1": "bbb222" },
      });
      expect(claimed.outcome).toBe("claimed");
      if (claimed.outcome !== "claimed") throw new Error("unreachable");

      recordTrustedVerificationArtifact(studioDb, {
        id: "art-pass-1",
        spaceId: "sp-s",
        runId: claimed.run.id,
        executionBaselineRevisionId: "rev-2",
        commitShaByRepo: { "repo-1": "bbb222" },
        kind: "integration_test",
        outcome: "passed",
        exitCode: 0,
        executedTestCount: 5,
        assertionDelta: 0,
        durationMs: 20,
        rawLogHash: "hash",
        evidenceSummary: "ok",
      });

      const readyBrief = createMilestoneDecisionBrief(studioDb, {
        briefId: "brief-ok",
        spaceId: "sp-s",
        projectId: "proj-s",
        milestoneId: "ms-1",
        authorityUserId: "lead-approver",
        targetOutcome: "T",
        mechanismSummary: "M",
        costAndTradeoffs: [],
        affectedModules: [],
        verifiedFacts: ["ok"],
      });
      expect(readyBrief.payload.verdictAndActions.recommendedVerdict).toBe("ship");

      // P2: Non-approver principal is rejected by authorityPolicy.
      expect(
        approveDecisionBrief(studioDb, {
          spaceId: "sp-s",
          briefId: "brief-ok",
          expectedBaselineRevisionId: "rev-2",
          expectedPreviewManifestHash: readyBrief.candidateManifestHash,
          verdict: "ship",
          decidedBy: "unauthorized-user",
        }),
      ).toEqual({ approved: false, reason: "APPROVAL_AUTHORITY_DENIED" });

      expect(
        approveDecisionBrief(studioDb, {
          spaceId: "sp-s",
          briefId: "brief-ok",
          expectedBaselineRevisionId: "rev-2",
          expectedPreviewManifestHash: readyBrief.candidateManifestHash,
          verdict: "ship",
          decidedBy: "lead-approver",
        }).approved,
      ).toBe(true);

      createAuthorizationGrant(studioDb, {
        id: "g-rel",
        spaceId: "sp-s",
        principalId: "lead-releaser",
        resourceRef: "proj-s",
        actions: ["deliver"],
        authVersion: 1,
        expiresAt: "2028-01-01T00:00:00Z",
      });

      // P1 #7: external_action_key is persisted BEFORE executeAdapter runs!
      let persistedKeyInsideAdapter: string | null = null;
      const delivered = await executeAuthorizedDelivery(studioDb, {
        spaceId: "sp-s",
        projectId: "proj-s",
        milestoneId: "ms-1",
        briefId: "brief-ok",
        runId: claimed.run.id,
        expectedFencingToken: claimed.run.fencingToken,
        expectedCandidateManifestHash: readyBrief.candidateManifestHash,
        principalId: "lead-releaser",
        repoTargets: [{ repoBindingId: "repo-1", adapter: "direct_merge" }],
        executeAdapter: async ({ externalActionKey }) => {
          const row = studioDb.db
            .prepare("SELECT external_action_key FROM execution_runs WHERE space_id = ? AND id = ?")
            .get("sp-s", claimed.run.id) as { external_action_key: string | null };
          persistedKeyInsideAdapter = row.external_action_key;
          expect(row.external_action_key).toBe(externalActionKey);
          return "ok";
        },
      });
      expect(delivered.delivered).toBe(true);
      expect(persistedKeyInsideAdapter).toBeTruthy();

      // Re-delivering completed run MUST fail (RUN_NOT_RUNNING:completed).
      const replay = await executeAuthorizedDelivery(studioDb, {
        spaceId: "sp-s",
        projectId: "proj-s",
        milestoneId: "ms-1",
        briefId: "brief-ok",
        runId: claimed.run.id,
        expectedFencingToken: claimed.run.fencingToken,
        expectedCandidateManifestHash: readyBrief.candidateManifestHash,
        principalId: "lead-releaser",
        repoTargets: [{ repoBindingId: "repo-1", adapter: "direct_merge" }],
        executeAdapter: async () => "ok",
      });
      expect(replay.delivered).toBe(false);
      expect(replay.reason).toBe("RUN_NOT_RUNNING:completed");

      // Also verify transitionExecutionRun enforces paused space.
      setSpacePaused(studioDb, { spaceId: "sp-s", paused: true });
      expect(() =>
        transitionExecutionRun(studioDb, {
          spaceId: "sp-s",
          runId: claimed.run.id,
          expectedFencingToken: claimed.run.fencingToken,
          nextStatus: "failed",
        }),
      ).toThrow(/SPACE_PAUSED/);
    } finally {
      studioDb.close();
    }
  });
});
