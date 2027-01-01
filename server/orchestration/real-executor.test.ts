import { createBotIdentity } from "../bots/identity";
import { createBotThread } from "../bots/threads";
import { readThreadTasks } from "../bots/thread-tasks";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { describe, expect, it } from "vitest";
import { StudioDatabase } from "../db/client";
import {
  createDraftDocumentVersion,
  createProject,
  freezeProjectRevision,
} from "../projects/service";
import { createSpace, setSpacePaused } from "../spaces/service";
import { approveDecisionBrief, claimExecutionRun } from "./idempotency";
import {
  assertSafeGitBranchName,
  computeAssertionDeltaFromDiff,
  StudioRealExecutor,
} from "./real-executor";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createSyntheticGitRepo(rootDir: string, options?: { omitIndexHtml?: boolean }): void {
  mkdirSync(join(rootDir, "src"), { recursive: true });
  writeFileSync(
    join(rootDir, "package.json"),
    JSON.stringify(
      {
        name: "synthetic-studio-target",
        version: "0.1.0",
        type: "module",
        scripts: {
          lint: "node --check src/app.mjs",
          test: "node --test src/app.test.mjs",
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(rootDir, "src/app.mjs"),
    `export function greet(name) {\n  return \`Hello, \${name}\`;\n}\n`,
  );
  writeFileSync(
    join(rootDir, "src/app.test.mjs"),
    `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { greet } from "./app.mjs";\ntest("greet works", () => {\n  assert.equal(greet("Studio"), "Hello, Studio");\n});\n`,
  );
  if (!options?.omitIndexHtml) {
    writeFileSync(join(rootDir, "index.html"), "<!doctype html><html><body><h1>Initial</h1></body></html>");
  }
  writeFileSync(join(rootDir, ".env"), "SECRET_MARKER=do-not-expose\n");

  git(["init", "-b", "main"], rootDir);
  git(["config", "user.name", "Synthetic Tester"], rootDir);
  git(["config", "user.email", "tester@local.invalid"], rootDir);
  git(["add", "-A"], rootDir);
  git(["commit", "-m", "chore: initial synthetic repo"], rootDir);
}

describe("StudioRealExecutor: hardened Git worktree, preview security, persistence, and authorized merge", () => {
  it("runs isolated worktree coding, real checks, hardened HTTP preview, reload persistence, and explicit grant-gated merge", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "paseo-studio-real-exec-"));
    const repoDir = join(tempRoot, "repo");
    const worktreesDir = join(tempRoot, "worktrees");
    const dbPath = join(tempRoot, "studio.db");
    mkdirSync(repoDir, { recursive: true });
    createSyntheticGitRepo(repoDir);

    const studioDb = new StudioDatabase({ dbPath, hostId: "host-real" });
    let archivedAgent = false;
    const executor = new StudioRealExecutor({
      studioDb,
      worktreesBaseDir: worktreesDir,
      authorizedRepoRoots: [tempRoot],
      deps: {
        spawnAgent: async ({ cwd }) => ({
          agentId: "agent-synth-1",
          waitForFinish: async () => {
            writeFileSync(
              join(cwd, "src/app.mjs"),
              `export function greet(name) {\n  return \`Hello, \${name}\`;\n}\nexport function formatStatus(label) {\n  return \`[OK] \${label}\`;\n}\n`,
            );
            writeFileSync(
              join(cwd, "src/app.test.mjs"),
              `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { greet, formatStatus } from "./app.mjs";\ntest("greet works", () => {\n  assert.equal(greet("Studio"), "Hello, Studio");\n});\ntest("formatStatus works", () => {\n  assert.equal(formatStatus("Ready"), "[OK] Ready");\n});\n`,
            );
            writeFileSync(
              join(cwd, "index.html"),
              "<!doctype html><html><body><h1>Studio Delivered Preview</h1></body></html>",
            );
            return { status: "idle", lastMessage: "Implemented formatStatus and tests." };
          },
          archive: async () => {
            archivedAgent = true;
          },
        }),
      },
    });

    try {
      createSpace(studioDb, {
        id: "space-real",
        slug: "space-real",
        name: "Real Space",
        isolationMode: "logical",
        defaultProfile: "solo_autonomous",
      });
      createProject(studioDb, { id: "proj-real", spaceId: "space-real", title: "Target App" });

      // P0 #2: Reject option-injected branch names and outside-root paths.
      expect(() => assertSafeGitBranchName("--orphan")).toThrow(/INVALID_GIT_BRANCH/);
      expect(() =>
        executor.bindProjectRepository({
          id: "repo-bad",
          spaceId: "space-real",
          projectId: "proj-real",
          repoSlug: "bad",
          localPath: repoDir,
          defaultBranch: "-bad-flag",
        }),
      ).toThrow(/INVALID_GIT_BRANCH/);

      executor.bindProjectRepository({
        id: "repo-primary",
        spaceId: "space-real",
        projectId: "proj-real",
        repoSlug: "target-app",
        localPath: repoDir,
        defaultBranch: "main",
        deliveryAdapter: "direct_merge",
      });
      createDraftDocumentVersion(studioDb, {
        id: "doc-spec",
        spaceId: "space-real",
        projectId: "proj-real",
        kind: "architecture",
        content: "Add formatStatus(label) returning '[OK] <label>' with tests.",
      });
      freezeProjectRevision(studioDb, {
        revisionId: "rev-real-1",
        spaceId: "space-real",
        projectId: "proj-real",
        revisionKind: "initial",
        taskTree: [
          {
            id: "ms-real-1",
            seq: 1,
            title: "Status Formatter",
            dependsOnMilestoneIds: [],
            acceptanceCriteria: ["formatStatus tested and preview live"],
            issues: [{ id: "iss-1", title: "Implement formatStatus", dependsOnIssueIds: [] }],
          },
        ],
        frozenBy: "operator",
      });

      const lead = createBotIdentity(studioDb, { id: "lead", spaceId: "space-real", name: "Lead", roleTemplateId: "orchestrator" });
      const thread = createBotThread(studioDb, { id: "conversation", spaceId: "space-real", botId: lead.id, projectId: "proj-real", title: "Delivery" });
      await expect(executor.dispatchMilestoneExecution({} as PaseoApi, {
        spaceId: "space-real", projectId: "other", parentThreadId: thread.id,
        milestoneId: "ms-real-1", authorityUserId: "operator", provider: "test",
      })).rejects.toThrow("TASK_THREAD_MISMATCH");
      const initial = await executor.dispatchMilestoneExecution({} as PaseoApi, {
        parentThreadId: thread.id,
        spaceId: "space-real",
        projectId: "proj-real",
        milestoneId: "ms-real-1",
        authorityUserId: "operator",
        provider: "codex/gpt-6-luna",
      });

      expect(initial.status).toBe("running");
      expect(existsSync(initial.worktreePath)).toBe(true);

      await executor.waitForRunCompletion(initial.runId);
      const finished = executor.getRun("space-real", initial.runId)!;
      expect(finished.status).toBe("completed");
      expect(finished.stage).toBe("awaiting_decision");
      expect(finished.passedArtifacts).toBe(2);
      const [task] = readThreadTasks(studioDb, thread.spaceId, thread.id);
      expect(task).toMatchObject({ id: initial.runId, title: "Status Formatter", stage: "awaiting_decision",
        previewUrl: finished.previewUrl, files: finished.changedFiles, commit: finished.candidateSha });
      expect(task!.steps.map(s => s.stage)).toEqual(["worktree", "coding", "verifying", "preview", "awaiting_decision"]);
      expect(task!.checks).toHaveLength(2);
      expect(finished.failedArtifacts).toBe(0);
      expect(finished.previewUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      // P0 #4: Preview server serves index.html with security headers, blocks dotfiles, returns 404 on missing files.
      const pageRes = await fetch(finished.previewUrl!);
      expect(pageRes.status).toBe(200);
      expect(pageRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(pageRes.headers.get("content-security-policy")).toContain("script-src 'none'");
      expect(await pageRes.text()).toContain("Studio Delivered Preview");

      expect((await fetch(`${finished.previewUrl}/.git`)).status).toBe(403);
      expect((await fetch(`${finished.previewUrl}/.git/config`)).status).toBe(403);
      expect((await fetch(`${finished.previewUrl}/.env`)).status).toBe(403);
      expect((await fetch(`${finished.previewUrl}/non-existent-asset.js`)).status).toBe(404);

      // P0 #1: Delivery without an explicit pre-existing AuthorizationGrant MUST fail closed!
      const noGrant = await executor.shipApprovedLocalMerge({
        spaceId: "space-real",
        runId: initial.runId,
        principalId: "operator",
      });
      expect(noGrant.delivered).toBe(false);
      expect(noGrant.reason).toBe("AUTH_DENIED:NO_ACTIVE_GRANT");

      // Issue explicit grant -> still blocked before Decision Brief approval!
      executor.grantDeliveryAuthorization({
        spaceId: "space-real",
        projectId: "proj-real",
        principalId: "operator",
      });
      const unapproved = await executor.shipApprovedLocalMerge({
        spaceId: "space-real",
        runId: initial.runId,
        principalId: "operator",
      });
      expect(unapproved.delivered).toBe(false);
      expect(unapproved.reason).toBe("BRIEF_NOT_DECIDED");

      // Approve Decision Brief with exact baseline + preview manifest hash.
      const approved = approveDecisionBrief(studioDb, {
        spaceId: "space-real",
        briefId: finished.briefId!,
        expectedBaselineRevisionId: "rev-real-1",
        expectedPreviewManifestHash: finished.candidateManifestHash!,
        verdict: "ship",
        decidedBy: "operator",
      });
      expect(approved.approved).toBe(true);

      // P1 #5: Dirty primary repo MUST block merge without altering main!
      writeFileSync(join(repoDir, "untracked.tmp"), "dirty");
      const dirtyBlocked = await executor.shipApprovedLocalMerge({
        spaceId: "space-real",
        runId: initial.runId,
        principalId: "operator",
      });
      expect(dirtyBlocked.delivered).toBe(false);
      expect(dirtyBlocked.reason).toContain("PRIMARY_REPO_DIRTY");
      rmSync(join(repoDir, "untracked.tmp"));

      // Re-open fresh executor over persisted SQLite DB (simulating plugin reload) -> run still exists!
      await executor.close();
      const reloadedExecutor = new StudioRealExecutor({
        studioDb,
        worktreesBaseDir: worktreesDir,
        authorizedRepoRoots: [tempRoot],
      });
      try {
        expect(reloadedExecutor.getRun("space-real", initial.runId)?.briefId).toBe(finished.briefId);
        // Reset execution_runs back to running? No — previous dirty fail marked run failed; verify P1 #7 blocks re-delivery of failed run!
        const blockedFailedRun = await reloadedExecutor.shipApprovedLocalMerge({
          spaceId: "space-real",
          runId: initial.runId,
          principalId: "operator",
        });
        expect(blockedFailedRun.delivered).toBe(false);
        expect(blockedFailedRun.reason).toBe("RUN_NOT_RUNNING:failed");
      } finally {
        await reloadedExecutor.close();
      }
      expect(archivedAgent).toBe(false);
    } finally {
      await executor.close();
      studioDb.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("delivers cleanly after reload, blocks duplicate delivery, escapes fallback HTML, and blocks test assertion deletion", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "paseo-studio-reload-ship-"));
    const repoDir = join(tempRoot, "repo");
    const worktreesDir = join(tempRoot, "worktrees");
    const dbPath = join(tempRoot, "studio.db");
    mkdirSync(repoDir, { recursive: true });
    createSyntheticGitRepo(repoDir, { omitIndexHtml: true });

    const studioDb = new StudioDatabase({ dbPath, hostId: "host-real" });
    const executor1 = new StudioRealExecutor({
      studioDb,
      worktreesBaseDir: worktreesDir,
      deps: {
        spawnAgent: async ({ cwd }) => ({
          agentId: "agent-xss-test",
          waitForFinish: async () => {
            writeFileSync(
              join(cwd, "src/app.mjs"),
              `export function greet(name) {\n  return \`Hello, \${name}\`;\n}\nexport function badge(x) {\n  return \`[\${x}]\`;\n}\n`,
            );
            // Include HTML special chars in filename to verify fallback HTML escaping!
            writeFileSync(join(cwd, "notes<script>.txt"), "safe");
            return { status: "idle", lastMessage: "done" };
          },
          archive: async () => {},
        }),
      },
    });

    try {
      createSpace(studioDb, {
        id: "space-r",
        slug: "space-r",
        name: "Reload Space",
        isolationMode: "logical",
        defaultProfile: "solo_autonomous",
      });
      createProject(studioDb, { id: "proj-r", spaceId: "space-r", title: "Reload App" });
      executor1.bindProjectRepository({
        id: "repo-primary",
        spaceId: "space-r",
        projectId: "proj-r",
        repoSlug: "reload-app",
        localPath: repoDir,
      });
      createDraftDocumentVersion(studioDb, {
        id: "doc-1",
        spaceId: "space-r",
        projectId: "proj-r",
        kind: "architecture",
        content: "Spec",
      });
      freezeProjectRevision(studioDb, {
        revisionId: "rev-r-1",
        spaceId: "space-r",
        projectId: "proj-r",
        revisionKind: "initial",
        taskTree: [
          {
            id: "ms-r-1",
            seq: 1,
            title: "M1",
            dependsOnMilestoneIds: [],
            acceptanceCriteria: ["ok"],
            issues: [{ id: "iss-1", title: "I1", dependsOnIssueIds: [] }],
          },
        ],
        frozenBy: "operator",
      });

      const run = await executor1.dispatchMilestoneExecution({} as PaseoApi, {
        spaceId: "space-r",
        projectId: "proj-r",
        milestoneId: "ms-r-1",
        authorityUserId: "operator",
        provider: "codex/gpt-6-luna",
      });
      await executor1.waitForRunCompletion(run.runId);
      const ready = executor1.getRun("space-r", run.runId)!;
      expect(ready.stage).toBe("awaiting_decision");

      // P0 #4: Fallback root HTML escapes `<script>` completely.
      const fallbackHtml = await (await fetch(ready.previewUrl!)).text();
      expect(fallbackHtml).not.toContain("<script>");
      expect(fallbackHtml).toContain("&lt;script&gt;");

      approveDecisionBrief(studioDb, {
        spaceId: "space-r",
        briefId: ready.briefId!,
        expectedBaselineRevisionId: "rev-r-1",
        expectedPreviewManifestHash: ready.candidateManifestHash!,
        verdict: "ship",
        decidedBy: "operator",
      });

      // Close executor1 (simulate plugin reload), run REAL recoverOnStartup() on executor2, and complete merge!
      await executor1.close();
      const executor2 = new StudioRealExecutor({ studioDb, worktreesBaseDir: worktreesDir });
      try {
        const rec = executor2.recoverOnStartup();
        expect(rec.keptAwaitingDecision).toContain(run.runId);
        expect(rec.markedFailed).not.toContain(run.runId);
        expect(executor2.getRun("space-r", run.runId)?.previewUrl).toBeNull();

        executor2.grantDeliveryAuthorization({
          spaceId: "space-r",
          projectId: "proj-r",
          principalId: "operator",
        });
        const shipped = await executor2.shipApprovedLocalMerge({
          spaceId: "space-r",
          runId: run.runId,
          principalId: "operator",
        });
        expect(shipped.delivered).toBe(true);
        expect(shipped.worktreeCleaned).toBe(true);
        expect(existsSync(run.worktreePath)).toBe(false);
        expect(readFileSync(join(repoDir, "src/app.mjs"), "utf8")).toContain("export function badge");

        // P1 #7: Re-delivering the already completed run MUST be blocked!
        const dupShip = await executor2.shipApprovedLocalMerge({
          spaceId: "space-r",
          runId: run.runId,
          principalId: "operator",
        });
        expect(dupShip.delivered).toBe(false);
        expect(dupShip.reason).toBe("RUN_NOT_RUNNING:completed");
      } finally {
        await executor2.close();
      }
    } finally {
      await executor1.close();
      studioDb.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("aborts mid-run normative drift cleanly, rolls back worktree on spawnAgent error, and blocks assertion deletion", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "paseo-studio-edge-"));
    const repoDir = join(tempRoot, "repo");
    const worktreesDir = join(tempRoot, "worktrees");
    mkdirSync(repoDir, { recursive: true });
    createSyntheticGitRepo(repoDir);

    // P2: Verify computeAssertionDeltaFromDiff detects deleted assertions AND whole-test-file deletion.
    expect(
      computeAssertionDeltaFromDiff(
        "--- a/src/app.test.mjs\n+++ b/src/app.test.mjs\n-assert.equal(a, b);\n-expect(x).toBe(1);\n+assert.equal(a, b);\n",
      ),
    ).toBe(-1);
    expect(
      computeAssertionDeltaFromDiff(
        "--- a/src/deleted.test.mjs\n+++ /dev/null\n-test('removed', () => {\n-  assert.equal(1, 1);\n-});\n",
      ),
    ).toBe(-2);

    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-real" });
    try {
      createSpace(studioDb, {
        id: "space-e",
        slug: "space-e",
        name: "Edge Space",
        isolationMode: "logical",
        defaultProfile: "solo_autonomous",
      });
      createProject(studioDb, { id: "proj-e", spaceId: "space-e", title: "Edge App" });
      const baseExec = new StudioRealExecutor({ studioDb, worktreesBaseDir: worktreesDir });
      baseExec.bindProjectRepository({
        id: "repo-primary",
        spaceId: "space-e",
        projectId: "proj-e",
        repoSlug: "edge-app",
        localPath: repoDir,
      });
      createDraftDocumentVersion(studioDb, {
        id: "doc-1",
        spaceId: "space-e",
        projectId: "proj-e",
        kind: "architecture",
        content: "v1",
      });
      freezeProjectRevision(studioDb, {
        revisionId: "rev-e-1",
        spaceId: "space-e",
        projectId: "proj-e",
        revisionKind: "initial",
        taskTree: [
          {
            id: "ms-e-1",
            seq: 1,
            title: "M1",
            dependsOnMilestoneIds: [],
            acceptanceCriteria: ["ok"],
            issues: [{ id: "iss-1", title: "I1", dependsOnIssueIds: [] }],
          },
        ],
        frozenBy: "operator",
      });
      await baseExec.close();

      // 1. P1 #5: Failed spawnAgent rolls back created worktree & branch cleanly!
      const failingSpawnExec = new StudioRealExecutor({
        studioDb,
        worktreesBaseDir: worktreesDir,
        deps: {
          spawnAgent: async () => {
            throw new Error("SPAWN_FAILED");
          },
        },
      });
      const bot = createBotIdentity(studioDb, { id: "lead", spaceId: "space-e", name: "Lead", roleTemplateId: "orchestrator" });
      const parent = createBotThread(studioDb, { id: "origin", spaceId: "space-e", botId: bot.id, projectId: "proj-e", title: "Test" });
      await expect(
        failingSpawnExec.dispatchMilestoneExecution({} as PaseoApi, {
          parentThreadId: parent.id,
          spaceId: "space-e",
          projectId: "proj-e",
          milestoneId: "ms-e-1",
          authorityUserId: "operator",
          provider: "codex/gpt-6-luna",
        }),
      ).rejects.toThrow("SPAWN_FAILED");
      expect(readThreadTasks(studioDb, "space-e", parent.id)[0]).toMatchObject({stage:"failed", error:"SPAWN_FAILED"});
      expect(git(["worktree", "list", "--porcelain"], repoDir).split("worktree ").length - 1).toBe(1);
      await failingSpawnExec.close();

      // 2. P1 #6: Mid-run normative revision aborts background completion & prevents stale DecisionBrief!
      let releaseAgent!: () => void;
      const agentBarrier = new Promise<void>((r) => {
        releaseAgent = r;
      });
      const driftExec = new StudioRealExecutor({
        studioDb,
        worktreesBaseDir: worktreesDir,
        deps: {
          spawnAgent: async ({ cwd }) => ({
            agentId: "agent-drift",
            waitForFinish: async () => {
              await agentBarrier;
              writeFileSync(join(cwd, "src/app.mjs"), "export function greet() { return 'old'; }\n");
              return { status: "idle" };
            },
            archive: async () => {},
          }),
        },
      });
      const runDrift = await driftExec.dispatchMilestoneExecution({} as PaseoApi, {
        spaceId: "space-e",
        projectId: "proj-e",
        milestoneId: "ms-e-1",
        authorityUserId: "operator",
        provider: "codex/gpt-6-luna",
      });

      // Trigger mid-execution normative freeze while agent is coding!
      createDraftDocumentVersion(studioDb, {
        id: "doc-1",
        spaceId: "space-e",
        projectId: "proj-e",
        kind: "architecture",
        content: "v2 normative",
      });
      freezeProjectRevision(studioDb, {
        revisionId: "rev-e-2",
        spaceId: "space-e",
        projectId: "proj-e",
        revisionKind: "normative",
        taskTree: [
          {
            id: "ms-e-1",
            seq: 1,
            title: "M1 v2",
            dependsOnMilestoneIds: [],
            acceptanceCriteria: ["v2"],
            issues: [{ id: "iss-1", title: "I1 v2", dependsOnIssueIds: [] }],
          },
        ],
        frozenBy: "operator",
      });

      releaseAgent();
      await driftExec.waitForRunCompletion(runDrift.runId);
      const afterDrift = driftExec.getRun("space-e", runDrift.runId)!;
      expect(afterDrift.status).toBe("failed");
      expect(afterDrift.briefId).toBeNull();
      expect(afterDrift.previewUrl).toBeNull();
      const msRow = studioDb.db
        .prepare("SELECT status FROM milestones WHERE space_id = ? AND id = ?")
        .get("space-e", "ms-e-1") as { status: string };
      expect(msRow.status).toBe("paused");
      await driftExec.close();

      // 3. P2: Deleting test assertions during real coding fails gate without leaking preview or running status!
      const deleteAssertExec = new StudioRealExecutor({
        studioDb,
        worktreesBaseDir: worktreesDir,
        deps: {
          spawnAgent: async ({ cwd }) => ({
            agentId: "agent-del-assert",
            waitForFinish: async () => {
              writeFileSync(join(cwd, "src/app.test.mjs"), "import test from 'node:test';\ntest('empty', () => {});\n");
              return { status: "idle" };
            },
            archive: async () => {},
          }),
        },
      });
      const runDel = await deleteAssertExec.dispatchMilestoneExecution({} as PaseoApi, {
        spaceId: "space-e",
        projectId: "proj-e",
        milestoneId: "ms-e-1",
        authorityUserId: "operator",
        provider: "codex/gpt-6-luna",
      });
      await deleteAssertExec.waitForRunCompletion(runDel.runId);
      const afterDel = deleteAssertExec.getRun("space-e", runDel.runId)!;
      expect(afterDel.status).toBe("failed");
      expect(afterDel.error).toBe("TEST_ASSERTION_REDUCTION_BLOCKED");
      expect(afterDel.previewUrl).toBeNull();
      const execRow = studioDb.db
        .prepare("SELECT status FROM execution_runs WHERE space_id = ? AND id = ?")
        .get("space-e", runDel.runId) as { status: string };
      expect(execRow.status).toBe("failed");
      await deleteAssertExec.close();

      // 4. P1 #12: Paused Space with an orphaned 'running' execution_run MUST NOT crash recoverOnStartup() or impact sibling Spaces!
      createSpace(studioDb, {
        id: "space-healthy",
        slug: "space-healthy",
        name: "Healthy Sibling",
        isolationMode: "logical",
        defaultProfile: "solo_autonomous",
      });
      const zombieRun = claimExecutionRun(studioDb, {
        id: "run-paused-zombie",
        spaceId: "space-e",
        projectId: "proj-e",
        milestoneId: "ms-e-1",
        executionBaselineRevisionId: "rev-e-2",
        stage: "implement_and_verify",
        targetKey: "ms-e-1:zombie",
        attemptNo: 1,
        requestId: "req-paused-zombie",
      });
      expect(zombieRun.outcome).toBe("claimed");
      setSpacePaused(studioDb, { spaceId: "space-e", paused: true });

      const rebootExec = new StudioRealExecutor({ studioDb, worktreesBaseDir: worktreesDir });
      try {
        const rec = rebootExec.recoverOnStartup();
        expect(rec.failedSpaceIds).toEqual([]);
        expect(rec.markedFailed).toContain("run-paused-zombie");
        const zombieRow = studioDb.db
          .prepare("SELECT status FROM execution_runs WHERE space_id = ? AND id = ?")
          .get("space-e", "run-paused-zombie") as { status: string };
        expect(zombieRow.status).toBe("failed");
      } finally {
        await rebootExec.close();
      }
    } finally {
      studioDb.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
