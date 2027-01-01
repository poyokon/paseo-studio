import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../shared/hash";
import { createAuthorizationGrant } from "../auth/grants";
import { StudioCredentialVault } from "../auth/vault";
import { createBotIdentity } from "../bots/identity";
import { searchBotMemories, writeBotMemory } from "../bots/memory";
import { dispatchDelegation, updateDelegationStatus } from "../bots/threads";
import {
  createMilestoneDecisionBrief,
  executeAuthorizedDelivery,
  registerMilestonePreview,
} from "../delivery/preview-and-release";
import { ingestObservabilityEvent } from "../observability/service";
import {
  mergeIssueWithSerialRebase,
  selectReadyIssues,
  startMilestoneExecution,
} from "../orchestration/factory";
import { approveDecisionBrief, claimExecutionRun } from "../orchestration/idempotency";
import { recordPreFreezeCrossCheck } from "../projects/cross-check";
import {
  createDraftDocumentVersion,
  createProject,
  freezeProjectRevision,
} from "../projects/service";
import { runCandidateDeterministicGate } from "../qa/gates";
import { createSpace } from "../spaces/service";
import { adoptDesignAssetIntoProject, createDesignAsset } from "../tools/design-and-insights";
import { recordTokenUsage, summarizeTokenLedger } from "../tools/models-and-ledger";
import { createTodo, listScopedTodos } from "../tools/personal-tools";
import { StudioRuntime } from "./lifecycle";
import { SafePluginUpdater } from "./updater";

describe("End-to-end Paseo Studio v1.0 lifecycle (M0 -> M5)", () => {
  it("runs an end-to-end multi-space Project from Plan & Design freeze through autonomous execution, delivery, observability, and tools", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "paseo-studio-e2e-"));
    const runtime = new StudioRuntime({ dbPath: join(tempDir, "studio.db"), hostId: "host-main" });

    try {
      // 1. M1: Create two isolated Spaces with identical role/project names.
      createSpace(runtime.studioDb, {
        id: "space-solo",
        slug: "space-solo",
        name: "Personal Studio",
        isolationMode: "logical",
        defaultProfile: "solo_autonomous",
      });
      createSpace(runtime.studioDb, {
        id: "space-team",
        slug: "space-team",
        name: "Team Studio",
        isolationMode: "dedicated_host",
        defaultProfile: "team_governed",
      });

      createBotIdentity(runtime.studioDb, {
        id: "orch-1",
        spaceId: "space-solo",
        name: "Orchestrator",
        roleTemplateId: "orchestrator",
      });
      createBotIdentity(runtime.studioDb, {
        id: "arch-1",
        spaceId: "space-solo",
        name: "Architect",
        roleTemplateId: "architect",
      });

      writeBotMemory(runtime.studioDb, {
        id: "mem-1",
        spaceId: "space-solo",
        botId: "orch-1",
        topic: "architecture",
        content: "Use SQLite WAL with composite space_id foreign keys",
      });
      expect(
        searchBotMemories(runtime.studioDb, { spaceId: "space-solo", botId: "orch-1", query: "WAL" }),
      ).toHaveLength(1);

      const del = dispatchDelegation(runtime.studioDb, {
        id: "del-1",
        spaceId: "space-solo",
        fromBotId: "orch-1",
        toBotId: "arch-1",
        title: "Cross-check v1 spec",
        instructions: "Review contracts",
        requestId: "req-del-1",
      });
      expect(del.disposition).toBe("created");
      updateDelegationStatus(runtime.studioDb, {
        spaceId: "space-solo",
        delegationId: "del-1",
        status: "completed",
        receiptSummary: "Contracts verified",
      });

      // 2. M2: Plan & Design -> Dual-model cross-check -> Atomic ProjectRevision freeze.
      createProject(runtime.studioDb, {
        id: "proj-v1",
        spaceId: "space-solo",
        title: "Studio App",
      });
      createDraftDocumentVersion(runtime.studioDb, {
        id: "doc-arch",
        spaceId: "space-solo",
        projectId: "proj-v1",
        kind: "architecture",
        content: "# Studio Architecture",
      });
      const cc = recordPreFreezeCrossCheck(runtime.studioDb, {
        id: "cc-v1",
        spaceId: "space-solo",
        projectId: "proj-v1",
        authorityUserId: "owner-1",
        targetOutcome: "Ship v1",
        reviewerA: { role: "architect", model: "gpt-6.3-astra", costAndTradeoffs: ["Single writer"], findings: [] },
        reviewerB: { role: "qa", model: "gemini-4-neon", costAndTradeoffs: ["Headless gate"], findings: [] },
      });
      expect(cc.dualModelVerified).toBe(true);
      expect(cc.verdict).toBe("ready_to_freeze");

      freezeProjectRevision(runtime.studioDb, {
        revisionId: "rev-1",
        spaceId: "space-solo",
        projectId: "proj-v1",
        revisionKind: "initial",
        taskTree: [
          {
            id: "ms-1",
            seq: 1,
            title: "Ship Core",
            dependsOnMilestoneIds: [],
            acceptanceCriteria: ["All gates green"],
            issues: [{ id: "iss-1", title: "Implement core", dependsOnIssueIds: [] }],
          },
        ],
        frozenBy: "owner-1",
      });

      // 3. M3a/M3b: Hands-off Orchestrator execution -> deterministic runner -> preview -> Decision Brief -> delivery.
      createAuthorizationGrant(runtime.studioDb, {
        id: "grant-deliver",
        spaceId: "space-solo",
        principalId: "owner-1",
        resourceRef: "proj-v1",
        actions: ["deliver"],
        authVersion: 1,
        expiresAt: "2027-02-01T00:00:00.000Z",
      });

      startMilestoneExecution(runtime.studioDb, {
        spaceId: "space-solo",
        projectId: "proj-v1",
        milestoneId: "ms-1",
      });
      expect(
        selectReadyIssues(runtime.studioDb, { spaceId: "space-solo", projectId: "proj-v1", milestoneId: "ms-1" }),
      ).toEqual(["iss-1"]);

      const manifest = { "repo-core": "a1b2c3d" };
      claimExecutionRun(runtime.studioDb, {
        id: "run-1",
        spaceId: "space-solo",
        projectId: "proj-v1",
        milestoneId: "ms-1",
        issueId: "iss-1",
        executionBaselineRevisionId: "rev-1",
        stage: "verify",
        targetKey: "iss-1",
        attemptNo: 1,
        requestId: "req-run-1",
        commitShaByRepo: manifest,
      });

      const gate = await runCandidateDeterministicGate(runtime.studioDb, {
        spaceId: "space-solo",
        runId: "run-1",
        executionBaselineRevisionId: "rev-1",
        commitShaByRepo: manifest,
        executeArchLint: () => ({
          passed: true,
          exitCode: 0,
          executedTestCount: 5,
          assertionDelta: 0,
          durationMs: 12,
          rawLog: "ok",
          summary: "5 guardrails green",
        }),
        executeIntegrationTests: () => ({
          passed: true,
          exitCode: 0,
          executedTestCount: 25,
          assertionDelta: 5,
          durationMs: 320,
          rawLog: "ok",
          summary: "25 tests green",
        }),
      });
      expect(gate.passed).toBe(true);

      await mergeIssueWithSerialRebase(runtime.studioDb, {
        spaceId: "space-solo",
        projectId: "proj-v1",
        milestoneId: "ms-1",
        issueId: "iss-1",
        integrationBranchesByRepo: { "repo-core": "ms/1" },
        rebaseAndReverify: async () => ({ ok: true, reason: "clean" }),
      });

      const { previewManifestHash } = registerMilestonePreview(runtime.studioDb, {
        spaceId: "space-solo",
        projectId: "proj-v1",
        milestoneId: "ms-1",
        previewRefsByRepo: {
          "repo-core": { url: "http://127.0.0.1:42001", commitSha: "a1b2c3d", port: 42001, builtAt: "2027-01-01T12:00:00.000Z" },
        },
      });

      createMilestoneDecisionBrief(runtime.studioDb, {
        briefId: "brief-1",
        spaceId: "space-solo",
        projectId: "proj-v1",
        milestoneId: "ms-1",
        authorityUserId: "owner-1",
        targetOutcome: "Deliver M1",
        mechanismSummary: "Clean modular runtime",
        costAndTradeoffs: ["Minimal overhead"],
        affectedModules: ["server/"],
        verifiedFacts: ["25 tests green"],
      });

      expect(runtime.readStatus().pendingBriefCount).toBe(1);

      expect(
        approveDecisionBrief(runtime.studioDb, {
          spaceId: "space-solo",
          briefId: "brief-1",
          expectedBaselineRevisionId: "rev-1",
          expectedPreviewManifestHash: previewManifestHash,
          verdict: "ship",
          decidedBy: "owner-1",
        }).approved,
      ).toBe(true);

      claimExecutionRun(runtime.studioDb, {
        id: "run-del",
        spaceId: "space-solo",
        projectId: "proj-v1",
        milestoneId: "ms-1",
        executionBaselineRevisionId: "rev-1",
        stage: "delivery",
        targetKey: "ms-1",
        attemptNo: 1,
        requestId: "req-del-exec",
        commitShaByRepo: manifest,
      });

      const delivered = await executeAuthorizedDelivery(runtime.studioDb, {
        spaceId: "space-solo",
        projectId: "proj-v1",
        milestoneId: "ms-1",
        briefId: "brief-1",
        runId: "run-del",
        expectedFencingToken: 1,
        expectedCandidateManifestHash: previewManifestHash,
        principalId: "owner-1",
        repoTargets: [{ repoBindingId: "repo-core", adapter: "direct_merge" }],
        executeAdapter: async () => "ok",
        nowIso: "2027-01-01T12:10:00.000Z",
      });
      expect(delivered.delivered).toBe(true);

      // 4. M4 & M5: Post-deploy observability, Vault, Space-scoped tools, Design Learning, and Safe Updater.
      const obs = ingestObservabilityEvent(runtime.studioDb, {
        spaceId: "space-solo",
        projectId: "proj-v1",
        source: "telemetry",
        severity: "warning",
        fingerprint: "slow-query:1",
        linkedMilestoneId: "ms-1",
        linkedCommitSha: "a1b2c3d",
        readonlyDiagnosis: "Latency spike above 500ms",
      });
      expect(obs.event.suggestedDecisionBriefId).toBeTruthy();

      const vault = new StudioCredentialVault();
      vault.unlock();
      vault.saveEntry({ id: "v-1", spaceId: "space-solo", name: "Token", kind: "api_key", secretValue: "synthetic-v1" });
      vault.lock();
      expect(vault.isUnlocked()).toBe(false);

      createTodo(runtime.studioDb, { id: "td-1", spaceScope: "space-solo", title: "Review latency" });
      expect(listScopedTodos(runtime.studioDb, "space-team")).toHaveLength(0);

      recordTokenUsage(runtime.studioDb, {
        spaceScope: "space-solo",
        provider: "antigravity",
        model: "gemini-4-neon",
        turnKey: "e2e-turn-1",
        inputTokens: 500,
        outputTokens: 120,
        durationMs: 400,
      });
      expect(summarizeTokenLedger(runtime.studioDb, "space-solo").totalInputTokens).toBe(500);

      createDesignAsset(runtime.studioDb, {
        id: "da-1",
        spaceScope: "space-solo",
        title: "Typography Scale",
        kind: "rule",
        rules: ["Use theme.fontSize tokens"],
      });
      expect(
        adoptDesignAssetIntoProject(runtime.studioDb, {
          spaceId: "space-solo",
          projectId: "proj-v1",
          assetId: "da-1",
        }).proposalId,
      ).toBeTruthy();

      const updater = new SafePluginUpdater({ version: "0.1.0", commitSha: "a1b2c3d" });
      const applied = updater.applyUpdate(
        {
          version: "0.2.0",
          commitSha: "b2c3d4e",
          bundleContent: "bundle-v0.2.0",
          expectedSha256: sha256Hex("bundle-v0.2.0"),
        },
        { healthCheck: () => true },
      );
      expect(applied.updated).toBe(true);
    } finally {
      runtime.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
