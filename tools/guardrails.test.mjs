import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectProjectFiles,
  evaluateGuardrails,
  ruleFailClosedAndNoSecrets,
  ruleFrozenBaselineImmutability,
  ruleLayerAndSingleWriter,
  rulePublicRepoHygiene,
  ruleSpaceBoundary,
  verifyCandidateRule,
} from "./guardrails.mjs";
import { allocateDynamicPort, runLocalCi } from "./local-ci.mjs";

const REPO_ROOT = resolve(new URL("..", import.meta.url).pathname);

describe("5 Hard Architectural Guardrails + Double-Sample Graduation Harness", () => {
  it("passes all 5 guardrails across the real repository with zero violations", () => {
    const files = collectProjectFiles(REPO_ROOT);
    expect(files.length).toBeGreaterThan(10);
    expect(evaluateGuardrails(files)).toEqual([]);
  });

  it("Rule 1 (space-boundary): rejects tenant SQL missing space_id", () => {
    const hits = ruleSpaceBoundary({
      relPath: "server/orchestration/bad.ts",
      content: 'db.prepare("SELECT * FROM projects WHERE id = ?").get(id);',
      isBinary: false,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.rule).toBe("space-boundary");
  });

  it("Rule 2 (layer-and-single-writer): rejects client->server import, HTML in client, root TS module, and non-QA artifact writes", () => {
    expect(
      ruleLayerAndSingleWriter({
        relPath: "client/bad.tsx",
        content: 'import { x } from "../server/db/client"; export const A = () => <div className="x" />;',
        isBinary: false,
      }).length,
    ).toBeGreaterThanOrEqual(2);

    expect(
      ruleLayerAndSingleWriter({
        relPath: "stray-root.ts",
        content: "export const bad = 1;",
        isBinary: false,
      }),
    ).toHaveLength(1);

    expect(
      ruleLayerAndSingleWriter({
        relPath: "server/orchestration/forge.ts",
        content: 'db.prepare("INSERT INTO verification_artifacts (id, space_id) VALUES (?, ?)").run();',
        isBinary: false,
      }),
    ).toHaveLength(1);
  });

  it("Rule 3 (fail-closed-and-no-secrets): detects token and private key patterns", () => {
    const syntheticToken = ["gh", "p_", "A".repeat(28)].join("");
    const hits = ruleFailClosedAndNoSecrets({
      relPath: "server/auth/leak.ts",
      content: `const secret = "${syntheticToken}";`,
      isBinary: false,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.rule).toBe("fail-closed-and-no-secrets");
  });

  it("Rule 4 (frozen-baseline-immutability): rejects execution-layer mutation of project_revisions or project_documents", () => {
    const hits = ruleFrozenBaselineImmutability({
      relPath: "server/orchestration/rogue.ts",
      content: 'db.prepare("UPDATE project_revisions SET policy_json = ? WHERE space_id = ?").run();',
      isBinary: false,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.rule).toBe("frozen-baseline-immutability");

    // Expanded coverage: index.server.ts and server/delivery/ are also protected, as are space_scope tables.
    expect(
      ruleFrozenBaselineImmutability({
        relPath: "server/delivery/bad.ts",
        content: 'const q = "UPDATE project_documents SET status = \'draft\' WHERE space_id = ?";',
        isBinary: false,
      }),
    ).toHaveLength(1);
    expect(
      ruleSpaceBoundary({
        relPath: "index.server.ts",
        content: 'const q = "SELECT * FROM studio_todos WHERE id = ?";',
        isBinary: false,
      }),
    ).toHaveLength(1);
  });

  it("Rule 5 (public-repo-hygiene): detects local paths, private LAN IPs, and disallowed binary files", () => {
    const syntheticLocalPath = ["/", "Users", "/developer/private"].join("");
    const syntheticLanIp = ["192", "168", "1", "42"].join(".");
    const textHits = rulePublicRepoHygiene({
      relPath: "shared/fixture.ts",
      content: `const p = "${syntheticLocalPath}"; const ip = "${syntheticLanIp}";`,
      isBinary: false,
    });
    expect(textHits).toHaveLength(2);

    const binHits = rulePublicRepoHygiene({
      relPath: "fixtures/leaked.sqlite",
      content: "",
      isBinary: true,
    });
    expect(binHits).toHaveLength(1);
  });

  it("verifyCandidateRule blocks overly broad candidate rules that false-positive on existing good files", () => {
    const goodFiles = collectProjectFiles(REPO_ROOT);
    const overlyBroadRule = (file) =>
      file.content.includes("import")
        ? [{ rule: "too-broad", file: file.relPath, message: "blocked import" }]
        : [];

    const rejected = verifyCandidateRule(overlyBroadRule, {
      badSamples: [{ relPath: "server/x.ts", content: 'import "bad";', isBinary: false }],
      goodFiles,
    });
    expect(rejected.passed).toBe(false);
    expect(rejected.falsePositives.length).toBeGreaterThan(0);

    const marker = ["FORBIDDEN", "SYNTHETIC", "MARKER"].join("_");
    const preciseRule = (file) =>
      file.content.includes(marker)
        ? [{ rule: "precise", file: file.relPath, message: "caught marker" }]
        : [];

    const accepted = verifyCandidateRule(preciseRule, {
      badSamples: [{ relPath: "server/x.ts", content: `const a = "${marker}";`, isBinary: false }],
      goodFiles,
    });
    expect(accepted.passed).toBe(true);
  });
});

describe("Local CI isolated read-only worktree runner", () => {
  it("allocates dynamic ports and runs inside a detached temp worktree without touching the active working tree", async () => {
    const port = await allocateDynamicPort();
    expect(port).toBeGreaterThan(1024);

    const tempRepo = mkdtempSync(join(tmpdir(), "paseo-studio-localci-"));
    try {
      execFileSync("git", ["init", "-b", "main", tempRepo], { stdio: "pipe" });
      execFileSync("git", ["-C", tempRepo, "config", "user.name", "test-user"], { stdio: "pipe" });
      execFileSync("git", ["-C", tempRepo, "config", "user.email", "test@example.com"], { stdio: "pipe" });
      writeFileSync(join(tempRepo, "hello.txt"), "clean commit\n", "utf8");
      execFileSync("git", ["-C", tempRepo, "add", "hello.txt"], { stdio: "pipe" });
      execFileSync("git", ["-C", tempRepo, "commit", "-m", "chore: seed"], { stdio: "pipe" });

      // Dirty the active working tree to prove local CI only tests committed HEAD in an isolated worktree.
      writeFileSync(join(tempRepo, "untracked.tmp"), "dirty\n", "utf8");

      const result = await runLocalCi({
        repoDir: tempRepo,
        ref: "HEAD",
        commands: [[process.execPath, ["-e", 'const fs = require("node:fs"); if (fs.existsSync("untracked.tmp")) process.exit(1); console.log(process.env.PASEO_STUDIO_CI_PORT);']]],
      });

      expect(result.ok).toBe(true);
      expect(result.port).toBeGreaterThan(1024);
      expect(result.steps).toHaveLength(1);
      expect(result.steps[0]?.stdout.trim()).toBe(String(result.port));

      // Verify temporary worktree was cleaned up cleanly.
      const worktreeList = execFileSync("git", ["-C", tempRepo, "worktree", "list"], { encoding: "utf8" });
      expect(worktreeList.trim().split("\n")).toHaveLength(1);
    } finally {
      rmSync(tempRepo, { recursive: true, force: true });
    }
  });
});
