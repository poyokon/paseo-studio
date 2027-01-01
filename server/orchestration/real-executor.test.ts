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
import { createSpace } from "../spaces/service";
import { approveDecisionBrief } from "./idempotency";
import { StudioRealExecutor } from "./real-executor";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createSyntheticGitRepo(rootDir: string): void {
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
  writeFileSync(join(rootDir, "index.html"), "<!doctype html><html><body><h1>Initial</h1></body></html>");

  git(["init", "-b", "main"], rootDir);
  git(["config", "user.name", "Synthetic Tester"], rootDir);
  git(["config", "user.email", "tester@local.invalid"], rootDir);
  git(["add", "-A"], rootDir);
  git(["commit", "-m", "chore: initial synthetic repo"], rootDir);
}

describe("StudioRealExecutor: real Git worktree, deterministic runner, HTTP preview, and authorized merge", () => {
  it("runs isolated worktree coding, real lint/test checks, live HTTP preview probe, and authorized merge cleanup", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "paseo-studio-real-exec-"));
    const repoDir = join(tempRoot, "repo");
    const worktreesDir = join(tempRoot, "worktrees");
    mkdirSync(repoDir, { recursive: true });
    createSyntheticGitRepo(repoDir);

    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-real" });
    let archivedAgent = false;
    const executor = new StudioRealExecutor({
      studioDb,
      worktreesBaseDir: worktreesDir,
      deps: {
        spawnAgent: async ({ cwd }) => ({
          agentId: "agent-synth-1",
          waitForFinish: async () => {
            // Simulate a coding agent editing real files inside the isolated worktree.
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

      const initial = await executor.dispatchMilestoneExecution({} as PaseoApi, {
        spaceId: "space-real",
        projectId: "proj-real",
        milestoneId: "ms-real-1",
        authorityUserId: "operator",
        provider: "codex/gpt-6-luna",
      });

      expect(initial.status).toBe("running");
      expect(initial.agentId).toBe("agent-synth-1");
      expect(existsSync(initial.worktreePath)).toBe(true);

      await executor.waitForRunCompletion(initial.runId);
      const finished = executor.getRun("space-real", initial.runId)!;
      expect(finished.status).toBe("completed");
      expect(finished.stage).toBe("awaiting_decision");
      expect(finished.passedArtifacts).toBe(2);
      expect(finished.failedArtifacts).toBe(0);
      expect(finished.changedFiles).toContain("src/app.mjs");
      expect(finished.previewUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      // Verify real live HTTP preview responds with agent's new index.html!
      const pageRes = await fetch(finished.previewUrl!);
      expect(pageRes.status).toBe(200);
      expect(await pageRes.text()).toContain("Studio Delivered Preview");

      // Unapproved delivery MUST fail closed before human verdict.
      const unapproved = await executor.shipApprovedLocalMerge({
        spaceId: "space-real",
        runId: initial.runId,
        principalId: "operator",
        grantExplicitDeliveryAuth: true,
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

      // Now authorized local merge succeeds, updates main, cleans worktree, and archives agent!
      const shipped = await executor.shipApprovedLocalMerge({
        spaceId: "space-real",
        runId: initial.runId,
        principalId: "operator",
        grantExplicitDeliveryAuth: true,
      });
      expect(shipped.delivered).toBe(true);
      expect(shipped.mergedCommitSha).toBeTruthy();
      expect(shipped.worktreeCleaned).toBe(true);
      expect(shipped.agentArchived).toBe(true);
      expect(archivedAgent).toBe(true);
      expect(existsSync(initial.worktreePath)).toBe(false);
      expect(readFileSync(join(repoDir, "src/app.mjs"), "utf8")).toContain("formatStatus");
    } finally {
      await executor.close();
      studioDb.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("fails closed when agent produces no code changes (never fakes pass)", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "paseo-studio-nochange-"));
    const repoDir = join(tempRoot, "repo");
    mkdirSync(repoDir, { recursive: true });
    createSyntheticGitRepo(repoDir);

    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-real" });
    const executor = new StudioRealExecutor({
      studioDb,
      worktreesBaseDir: join(tempRoot, "worktrees"),
      deps: {
        spawnAgent: async () => ({
          agentId: "agent-noop",
          waitForFinish: async () => ({ status: "idle", lastMessage: "Did nothing." }),
          archive: async () => {},
        }),
      },
    });

    try {
      createSpace(studioDb, {
        id: "space-nc",
        slug: "space-nc",
        name: "No Change Space",
        isolationMode: "logical",
        defaultProfile: "solo_autonomous",
      });
      createProject(studioDb, { id: "proj-nc", spaceId: "space-nc", title: "No Change" });
      executor.bindProjectRepository({
        id: "repo-primary",
        spaceId: "space-nc",
        projectId: "proj-nc",
        repoSlug: "no-change",
        localPath: repoDir,
      });
      createDraftDocumentVersion(studioDb, {
        id: "doc-1",
        spaceId: "space-nc",
        projectId: "proj-nc",
        kind: "architecture",
        content: "Spec",
      });
      freezeProjectRevision(studioDb, {
        revisionId: "rev-nc-1",
        spaceId: "space-nc",
        projectId: "proj-nc",
        revisionKind: "initial",
        taskTree: [
          {
            id: "ms-nc-1",
            seq: 1,
            title: "M1",
            dependsOnMilestoneIds: [],
            acceptanceCriteria: ["change code"],
            issues: [{ id: "iss-1", title: "I1", dependsOnIssueIds: [] }],
          },
        ],
        frozenBy: "operator",
      });

      const run = await executor.dispatchMilestoneExecution({} as PaseoApi, {
        spaceId: "space-nc",
        projectId: "proj-nc",
        milestoneId: "ms-nc-1",
        authorityUserId: "operator",
        provider: "codex/gpt-6-luna",
      });
      await executor.waitForRunCompletion(run.runId);
      const finished = executor.getRun("space-nc", run.runId)!;
      expect(finished.status).toBe("failed");
      expect(finished.error).toBe("NO_CODE_CHANGES_PRODUCED");
      expect(finished.briefId).toBeNull();
    } finally {
      await executor.close();
      studioDb.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
