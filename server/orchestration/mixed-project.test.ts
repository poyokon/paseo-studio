import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { describe, expect, it } from "vitest";
import { StudioDatabase } from "../db/client";
import { createDraftDocumentVersion, createProject, freezeProjectRevision } from "../projects/service";
import { createSpace } from "../spaces/service";
import { testCounts } from "./repo-checks";
import { StudioRealExecutor } from "./real-executor";

// Only coding is simulated. Git, commands, evidence, application and HTTP are real.
function fixture(repo: string, scenario: string) {
  for (const sub of ["src", "tests", "web"]) mkdirSync(join(repo, sub), { recursive: true });
  const write = (path: string, text: string) => writeFileSync(join(repo, path), text);
  write("pyproject.toml", '[project]\nname="sample"\nversion="0.1.0"\n');
  write("tests/test_app.py", `import unittest
class TestApp(unittest.TestCase):
    def test_value(self):
        self.assertEqual(2, ${scenario === "python fails" || scenario === "both fail" ? 1 : 2})
`);
  write("src/version.py", "value = 1\n");
  write("src/app.py", `import json
from version import value
def application(environ, start_response):
    start_response("200 OK", [("Content-Type", "application/json")])
    return [json.dumps({"status": "${scenario === "not ready" ? "starting" : "ready"}",
                        "path": environ["PATH_INFO"], "value": value}).encode()]
`);
  write("web/package.json", JSON.stringify({scripts: {
    lint: "node --check failing.test.mjs",
    test: scenario === "missing command" ? undefined : scenario === "no tests" ? "node --version" : "node --test failing.test.mjs",
    build: "node build.mjs",
  }}));
  write("web/failing.test.mjs", `import test from "node:test";
test("front end", () => { ${scenario === "web fails" || scenario === "both fail" ? 'throw Error("broken");' : ""} });
`);
  write("web/index.html", '<h1>Actual App</h1><script type="module" src="/app.js"></script>');
  write("web/build.mjs", `import fs from "node:fs";
fs.mkdirSync("dist");
${scenario === "missing page" ? "" : 'fs.copyFileSync("index.html", "dist/index.html");'}
${scenario === "missing script" ? "" : `fs.writeFileSync("dist/app.js", "fetch('/api/value')");`}
`);
  if (scenario === "missing backend") rmSync(join(repo, "src/app.py"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("init", "-b", "main");
  git("add", "-A");
  git("-c", "user.name=Tester", "-c", "user.email=test@local.invalid", "commit", "-m", "Fixture");
}

describe("Python and web candidate", () => {
  it("counts runner summaries and ignores non-tests and skips", () => {
    for (const output of ["", "v24.0.0", "Ran 2 tests in 0.1s\nOK (skipped=2)", "# pass 0\n# skipped 1",
      "Tests  2 skipped (2)", "1 skipped in 0.10s"]) {
      expect(testCounts(output)).toEqual({ passed: 0, failed: 0 });
    }
    expect(testCounts("=== 1 failed, 3 passed in 0.14s ===")).toEqual({ passed: 3, failed: 1 });
    expect(testCounts(" Tests  1 failed | 2 passed (3)")).toEqual({ passed: 2, failed: 1 });
  });

  const previewErrors: Record<string, RegExp> = {
    "not ready": /PREVIEW_BACKEND_NOT_READY/,
    "missing backend": /PREVIEW_BACKEND_ENTRY/,
    "missing page": /PREVIEW_ENTRY/,
    "missing script": /PREVIEW_SCRIPT_MISSING/,
  };
  it.each(["both fail", "python fails", "web fails", "no tests", "missing command",
    ...Object.keys(previewErrors), "works"])(
    "%s", async (scenario) => {
      const root = mkdtempSync(join(tmpdir(), "studio-mixed-"));
      const repo = join(root, "repo");
      const db = new StudioDatabase({ dbPath: join(root, "studio.db"), hostId: "host" });
      const executor = new StudioRealExecutor({
        studioDb: db, authorizedRepoRoots: [root], worktreesBaseDir: join(root, "worktrees"),
        deps: { spawnAgent: async ({ cwd }) => ({
          agentId: "synthetic", archive: async () => {},
          waitForFinish: async () => {
            writeFileSync(join(cwd, "src/version.py"), "value = 2\n");
            return { status: "idle", lastMessage: "done" };
          },
        }) },
      });
      try {
        fixture(repo, scenario);
        const scope = { spaceId: "space", projectId: "project" };
        createSpace(db, { id: "space", slug: "space", name: "Mixed",
          isolationMode: "logical", defaultProfile: "solo_autonomous" });
        createProject(db, { id: "project", spaceId: "space", title: "App" });
        executor.bindProjectRepository({ ...scope, id: "repo", repoSlug: "app", localPath: repo });
        createDraftDocumentVersion(db, { ...scope, id: "doc", kind: "architecture", content: "Test app" });
        freezeProjectRevision(db, {
          ...scope, revisionId: "rev", revisionKind: "initial", frozenBy: "operator",
          taskTree: [{ id: "ms", seq: 1, title: "App", dependsOnMilestoneIds: [],
            acceptanceCriteria: ["Preview"], issues: [{ id: "issue", title: "Update", dependsOnIssueIds: [] }] }],
        });
        const { runId } = await executor.dispatchMilestoneExecution({} as PaseoApi, {
          ...scope, milestoneId: "ms", authorityUserId: "operator", provider: "test",
        });
        await executor.waitForRunCompletion(runId);
        const run = executor.getRun(scope.spaceId, runId)!;
        const evidence = db.db.prepare(`SELECT outcome, executed_test_count AS count, evidence_summary AS summary
          FROM verification_artifacts WHERE space_id = ? AND run_id = ? AND kind = 'integration_test'`)
          .get(scope.spaceId, runId);
        if (scenario !== "works") {
          expect(run, String(run.error)).toMatchObject({ stage: "failed", previewUrl: null, briefId: null });
          const expectedError = previewErrors[scenario];
          if (expectedError) {
            expect(run.error).toMatch(expectedError);
            expect(evidence).toMatchObject({ outcome: "passed", count: 2 });
          } else {
            expect(run.error).toBe("INTEGRATION_TESTS_FAILED");
            expect(evidence).toMatchObject({ outcome: "failed", count: ["no tests", "missing command"].includes(scenario) ? 1 : 2 });
            expect(evidence?.summary).toContain("unittest");
            expect(evidence?.summary).toContain("web");
          }
          return;
        }
        expect(run.stage, String(run.error)).toBe("awaiting_decision");
        expect(evidence).toMatchObject({ outcome: "passed", count: 2 });
        const url = run.previewUrl!;
        expect(await (await fetch(url)).text()).toContain("Actual App");
        expect(await (await fetch(url + "/app.js")).text()).toContain("fetch(");
        expect(await (await fetch(url + "/health/ready")).json()).toMatchObject({ status: "ready" });
        expect(await (await fetch(url + "/api/value")).json()).toMatchObject({ path: "/api/value", value: 2 });
        expect((await fetch(url + "/src/app.py")).status).toBe(404);
        await executor.stopPreview(runId);
        await expect(fetch(url)).rejects.toThrow();
      } finally {
        await executor.close();
        db.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
