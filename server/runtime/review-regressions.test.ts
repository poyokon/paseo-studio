import { describe, expect, it } from "vitest";
import { createAuthorizationGrant, evaluateAuthorization } from "../auth/grants";
import { evaluateToolExecution, StudioSecretProxy } from "../auth/tool-gate";
import { StudioCredentialVault } from "../auth/vault";
import { createBotIdentity } from "../bots/identity";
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
import {
  confirmTodoDelete,
  createTodo,
  listPromptBookmarks,
  requestTodoDeleteConfirmation,
  savePromptBookmark,
  upsertSessionOutline,
} from "../tools/personal-tools";
import { StudioRuntime } from "./lifecycle";

describe("PR #1 Review Regressions: P1 state machine, cross-space overwrite, timestamps, and authority policies", () => {
  it("prevents cross-space overwrite in bookmarks, outlines, SecretProxy, Vault, and avoids non-authority audit writes (P1 #9 + #11)", async () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-a" });
    try {
      createSpace(studioDb, { id: "sp-1", slug: "sp-1", name: "Space 1", isolationMode: "logical", defaultProfile: "solo_autonomous" });
      createSpace(studioDb, { id: "sp-2", slug: "sp-2", name: "Space 2", isolationMode: "logical", defaultProfile: "solo_autonomous" });

      // Same bookmark ID across two spaces must NOT overwrite each other.
      savePromptBookmark(studioDb, { id: "bm-shared", spaceScope: "sp-1", label: "S1", promptText: "P1", sortOrder: 1 });
      savePromptBookmark(studioDb, { id: "bm-shared", spaceScope: "sp-2", label: "S2", promptText: "P2", sortOrder: 1 });
      expect(listPromptBookmarks(studioDb, "sp-1")[0]?.promptText).toBe("P1");
      expect(listPromptBookmarks(studioDb, "sp-2")[0]?.promptText).toBe("P2");

      // Same threadId outline across two spaces must NOT collide.
      upsertSessionOutline(studioDb, {
        id: "out-1",
        spaceScope: "sp-1",
        threadId: "th-shared",
        chapters: ["C1"],
        notes: [],
        assistSettings: { nextPromptEnabled: false, autoTitleEnabled: true, outlineEnabled: true },
      });
      upsertSessionOutline(studioDb, {
        id: "out-1",
        spaceScope: "sp-2",
        threadId: "th-shared",
        chapters: ["C2"],
        notes: [],
        assistSettings: { nextPromptEnabled: false, autoTitleEnabled: true, outlineEnabled: true },
      });
      const rows = studioDb.db
        .prepare("SELECT space_scope, chapters_json FROM session_outlines WHERE thread_id = ? ORDER BY space_scope")
        .all("th-shared") as Array<{ space_scope: string; chapters_json: string }>;
      expect(rows).toEqual([
        { space_scope: "sp-1", chapters_json: '["C1"]' },
        { space_scope: "sp-2", chapters_json: '["C2"]' },
      ]);

      // StudioSecretProxy composite key prevents cross-space collision AND closes async revocation TOCTOU.
      const bot1 = createBotIdentity(studioDb, { id: "bot-1", spaceId: "sp-1", name: "B1", roleTemplateId: "orchestrator" });
      createAuthorizationGrant(studioDb, {
        id: "g-sec",
        spaceId: "sp-1",
        principalId: "u1",
        resourceRef: "res-1",
        actions: ["secret.use"],
        authVersion: 1,
        expiresAt: "2028-01-01T00:00:00Z",
      });
      const proxy = new StudioSecretProxy();
      proxy.registerHandle({ handleId: "same-id", spaceId: "sp-1", label: "L1", secretValue: "val-1" });
      proxy.registerHandle({ handleId: "same-id", spaceId: "sp-2", label: "L2", secretValue: "val-2" });

      // Concurrent revocation during decisionHook MUST prevent consumer from executing!
      let consumerCalled = false;
      const toctouRes = await proxy.useSecret(studioDb, {
        spaceId: "sp-1",
        handleId: "same-id",
        botId: bot1.id,
        humanPrincipalId: "u1",
        resourceRef: "res-1",
        decisionHook: async () => {
          proxy.revokeHandle({ spaceId: "sp-1", handleId: "same-id" });
          return "allow" as const;
        },
        consumer: () => {
          consumerCalled = true;
          return "should-not-run";
        },
      });
      expect(toctouRes.ok).toBe(false);
      expect(consumerCalled).toBe(false);

      // StudioCredentialVault composite key & space-scoped revocation.
      const vault = new StudioCredentialVault();
      vault.unlock();
      vault.saveEntry({ id: "cred-1", spaceId: "sp-1", name: "K1", kind: "api_key", secretValue: "s1" });
      vault.saveEntry({ id: "cred-1", spaceId: "sp-2", name: "K2", kind: "api_key", secretValue: "s2" });
      const req1 = vault.requestUse({ spaceId: "sp-1", entryId: "cred-1", purpose: "p1" });
      vault.approveUseRequest({ spaceId: "sp-1", requestId: req1.requestId });
      vault.revokeEntry({ spaceId: "sp-2", entryId: "cred-1" });
      const exec1 = vault.executeWithCredential({
        spaceId: "sp-1",
        requestId: req1.requestId,
        consumer: (v) => v,
      });
      expect(exec1).toEqual({ ok: true, result: "s1" });

      // Non-authority host denial in evaluateToolExecution MUST NOT write to tool_approval_audit!
      studioDb.db
        .prepare(
          `INSERT INTO spaces (id, slug, name, authority_host_id, isolation_mode, default_profile, created_at)
           VALUES ('sp-remote', 'sp-remote', 'Remote', 'host-other', 'dedicated_host', 'solo_autonomous', '2027-01-01T00:00:00Z')`,
        )
        .run();
      const remoteGate = await evaluateToolExecution(studioDb, {
        spaceId: "sp-remote",
        botId: "bot-x",
        humanPrincipalId: "u1",
        toolName: "git.push",
        resourceRef: "repo",
        action: "push",
        isWriteOperation: true,
      });
      expect(remoteGate.decision).toBe("denied");
      const auditCount = studioDb.db
        .prepare("SELECT COUNT(*) AS c FROM tool_approval_audit WHERE space_id = ?")
        .get("sp-remote") as { c: number };
      expect(auditCount.c).toBe(0);
    } finally {
      studioDb.close();
    }
  });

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

      // Paused space blocks submitJob & todo delete confirmation.
      createTodo(studioDb, { id: "td-1", spaceScope: "sp-t", title: "Task" });
      setSpacePaused(studioDb, { spaceId: "sp-t", paused: true });
      expect(() =>
        runtime.submitJob({ spaceId: "sp-t", requestId: "r1", kind: "k", payloadJson: "{}" }),
      ).toThrow(/SPACE_PAUSED/);
      expect(() =>
        requestTodoDeleteConfirmation(studioDb, { spaceScope: "sp-t", todoId: "td-1", expiresAtIso: "2028-01-01T00:00:00Z" }),
      ).toThrow(/SPACE_PAUSED/);
      expect(() =>
        confirmTodoDelete(studioDb, { spaceScope: "sp-t", todoId: "td-1", token: "x" }),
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
