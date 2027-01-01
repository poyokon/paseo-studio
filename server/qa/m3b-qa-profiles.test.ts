import { describe, expect, it } from "vitest";
import { resolveEffectivePipelinePolicy } from "../../shared/profiles";
import { StudioDatabase } from "../db/client";
import { claimExecutionRun } from "../orchestration/idempotency";
import {
  createDraftDocumentVersion,
  createProject,
  freezeProjectRevision,
} from "../projects/service";
import { createSpace } from "../spaces/service";
import { evaluateLintRuleGraduation, runBackwardCompatibilityGate } from "./compat-and-graduation";
import {
  type ExploratoryQaAdapter,
  runExploratoryQa,
  runPostMergeStagingQa,
} from "./exploratory-qa";

function seedRunContext(studioDb: StudioDatabase) {
  createSpace(studioDb, {
    id: "space-1",
    slug: "space-1",
    name: "QA Space",
    isolationMode: "logical",
    defaultProfile: "team_governed",
  });
  createProject(studioDb, { id: "proj-1", spaceId: "space-1", title: "Web App" });
  createDraftDocumentVersion(studioDb, {
    id: "doc-1",
    spaceId: "space-1",
    projectId: "proj-1",
    kind: "architecture",
    content: "# Architecture",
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
        acceptanceCriteria: ["QA passes"],
        issues: [{ id: "iss-1", title: "Feature", dependsOnIssueIds: [] }],
      },
    ],
    frozenBy: "user-1",
  });
  const manifest = { "repo-web": "abc999" };
  claimExecutionRun(studioDb, {
    id: "run-qa-1",
    spaceId: "space-1",
    projectId: "proj-1",
    milestoneId: "ms-1",
    executionBaselineRevisionId: "rev-1",
    stage: "exploratory_e2e",
    targetKey: "ms-1",
    attemptNo: 1,
    requestId: "req-qa-1",
    commitShaByRepo: manifest,
  });
  return { manifest };
}

describe("M3b: Pipeline Profiles, Two-Tier Exploratory QA, Backward-Compat Gate, and Lint Graduation", () => {
  it("keeps archLintRequired and assertionDeltaGateRequired permanently enabled across all 3 profiles", () => {
    const solo = resolveEffectivePipelinePolicy("solo_autonomous");
    const team = resolveEffectivePipelinePolicy("team_governed");
    const hotfix = resolveEffectivePipelinePolicy("fast_hotfix", { exploratoryQaEnabled: false });

    expect(solo.archLintRequired).toBe(true);
    expect(team.requireIndependentPrReview).toBe(true);
    expect(hotfix.requireFullPlanDesign).toBe(false);
    expect(hotfix.archLintRequired).toBe(true);
    expect(hotfix.assertionDeltaGateRequired).toBe(true);
  });

  it("marks exploratory QA as unverified when browser disconnects or session isolation is unconfirmed", async () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      const { manifest } = seedRunContext(studioDb);

      const disconnectedAdapter: ExploratoryQaAdapter = {
        kind: "web_browser",
        isConnected: () => false,
        confirmSessionIsolated: () => true,
        resetSandboxAndSession: () => undefined,
        explore: async () => ({ stepsExecuted: 0, tokensUsed: 0, durationMs: 0, findings: [], rawLog: "" }),
        reproduceFinding: () => false,
      };
      const res1 = await runExploratoryQa(studioDb, {
        spaceId: "space-1",
        runId: "run-qa-1",
        executionBaselineRevisionId: "rev-1",
        commitShaByRepo: manifest,
        diffSummary: "Changed checkout flow",
        adapter: disconnectedAdapter,
      });
      expect(res1.outcome).toBe("unverified");
      expect(res1.reason).toBe("ADAPTER_DISCONNECTED");

      const unisolatedAdapter: ExploratoryQaAdapter = {
        ...disconnectedAdapter,
        isConnected: () => true,
        confirmSessionIsolated: () => false,
      };
      const res2 = await runExploratoryQa(studioDb, {
        spaceId: "space-1",
        runId: "run-qa-1",
        executionBaselineRevisionId: "rev-1",
        commitShaByRepo: manifest,
        diffSummary: "Changed checkout flow",
        adapter: unisolatedAdapter,
      });
      expect(res2.outcome).toBe("unverified");
      expect(res2.reason).toBe("SESSION_ISOLATION_UNCONFIRMED");
    } finally {
      studioDb.close();
    }
  });

  it("reproduces real UI blockers twice, ignores single-shot flakes, and drafts pending Revert Brief on Staging QA failure", async () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      const { manifest } = seedRunContext(studioDb);
      let resetCalled = 0;

      const stagingAdapter: ExploratoryQaAdapter = {
        kind: "web_browser",
        isConnected: () => true,
        confirmSessionIsolated: () => true,
        resetSandboxAndSession: () => {
          resetCalled += 1;
        },
        explore: async () => ({
          stepsExecuted: 14,
          tokensUsed: 9500,
          durationMs: 3200,
          rawLog: "clicked nav -> console error on settings modal",
          findings: [
            {
              id: "bug-real",
              severity: "blocker",
              summary: "Settings modal crashes on save",
              impactTarget: "client/settings",
              consoleErrors: ["TypeError: undefined"],
            },
            {
              id: "bug-flake",
              severity: "blocker",
              summary: "Transient third-party CDN 503",
              impactTarget: "external-font",
              consoleErrors: ["503"],
            },
          ],
        }),
        reproduceFinding: (finding) => finding.id === "bug-real",
      };

      const { qaResult, revertDraftBriefId } = await runPostMergeStagingQa(studioDb, {
        spaceId: "space-1",
        projectId: "proj-1",
        milestoneId: "ms-1",
        runId: "run-qa-1",
        executionBaselineRevisionId: "rev-1",
        commitShaByRepo: manifest,
        authorityUserId: "user-1",
        diffSummary: "Updated settings modal",
        adapter: stagingAdapter,
      });

      expect(resetCalled).toBe(1);
      expect(qaResult.outcome).toBe("failed");
      expect(qaResult.confirmedBlockers.map((b) => b.id)).toEqual(["bug-real"]);
      expect(qaResult.flakyIgnored.map((b) => b.id)).toEqual(["bug-flake"]);
      expect(revertDraftBriefId).toBeTruthy();

      // Revert brief MUST sit in `pending` for human decision (never auto-reverted).
      const briefRow = studioDb.db
        .prepare("SELECT status, trigger FROM decision_briefs WHERE space_id = 'space-1' AND id = ?")
        .get(revertDraftBriefId!) as { status: string; trigger: string };
      expect(briefRow).toEqual({ status: "pending", trigger: "staging_revert_draft" });
    } finally {
      studioDb.close();
    }
  });

  it("runs backward-compatibility gate and enforces double-sample Lint rule graduation", async () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      const { manifest } = seedRunContext(studioDb);
      const compat = await runBackwardCompatibilityGate(studioDb, {
        spaceId: "space-1",
        runId: "run-qa-1",
        executionBaselineRevisionId: "rev-1",
        commitShaByRepo: manifest,
        legacyClientVersion: "1.4.0",
        executeCompatSuite: () => ({
          passed: false,
          exitCode: 1,
          executedContractCount: 15,
          durationMs: 410,
          rawLog: "missing legacy field foo",
          summary: "1/15 legacy contracts broken",
        }),
      });
      expect(compat.passed).toBe(false);

      const badRule = evaluateLintRuleGraduation(
        {
          id: "too-broad",
          description: "Flags every return",
          detect: (f) => (f.content.includes("return") ? "flagged" : null),
        },
        {
          badSamples: [{ relPath: "bad.ts", content: "return unsafe();" }],
          goodFiles: [{ relPath: "good.ts", content: "return safe();" }],
        },
      );
      expect(badRule.graduated).toBe(false);
      expect(badRule.falsePositivePaths).toEqual(["good.ts"]);

      const goodRule = evaluateLintRuleGraduation(
        {
          id: "no-unsafe-call",
          description: "Blocks unsafe()",
          detect: (f) => (f.content.includes("unsafe(") ? "flagged" : null),
        },
        {
          badSamples: [{ relPath: "bad.ts", content: "return unsafe();" }],
          goodFiles: [{ relPath: "good.ts", content: "return safe();" }],
        },
      );
      expect(goodRule.graduated).toBe(true);
    } finally {
      studioDb.close();
    }
  });
});
