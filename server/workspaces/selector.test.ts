import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { inspectWorkspaceRoot, resolvePathWithinRoot } from "./selector";

describe("#03 New Workspace sub-repo / Git root / non-Git selector", () => {
  it("detects single Git root, multi-subrepo workspace, and non-Git folders accurately", () => {
    const base = mkdtempSync(join(tmpdir(), "paseo-studio-ws-"));
    try {
      // 1. Multi-subrepo root (no .git at root, two nested git repos + one plain folder)
      const multiRoot = join(base, "multi");
      mkdirSync(join(multiRoot, "repo-api", ".git"), { recursive: true });
      mkdirSync(join(multiRoot, "repo-web", ".git"), { recursive: true });
      mkdirSync(join(multiRoot, "notes"), { recursive: true });

      const multiResult = inspectWorkspaceRoot(multiRoot);
      expect(multiResult.rootKind).toBe("non_git");
      expect(multiResult.candidates.map((c) => [c.relativePath, c.kind])).toEqual([
        [".", "non_git"],
        ["notes", "non_git"],
        ["repo-api", "git_subrepo"],
        ["repo-web", "git_subrepo"],
      ]);

      // 2. Single Git root
      const singleGit = join(base, "single-git");
      mkdirSync(join(singleGit, ".git"), { recursive: true });
      const singleResult = inspectWorkspaceRoot(singleGit);
      expect(singleResult.rootKind).toBe("git_root");
      expect(singleResult.candidates).toHaveLength(1);
      expect(singleResult.candidates[0]?.kind).toBe("git_root");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("blocks path traversal and symlink escapes outside the authorized workspace root", () => {
    const base = mkdtempSync(join(tmpdir(), "paseo-studio-escape-"));
    try {
      const spaceRoot = join(base, "space-1");
      const otherSpace = join(base, "space-2");
      mkdirSync(spaceRoot, { recursive: true });
      mkdirSync(otherSpace, { recursive: true });
      writeFileSync(join(otherSpace, "secret.txt"), "private", "utf8");
      symlinkSync(otherSpace, join(spaceRoot, "link-out"), "dir");

      expect(() => resolvePathWithinRoot(spaceRoot, "../space-2/secret.txt")).toThrow(
        /WORKSPACE_PATH_ESCAPE_DENIED/,
      );
      expect(() => resolvePathWithinRoot(spaceRoot, "link-out/secret.txt")).toThrow(
        /WORKSPACE_PATH_ESCAPE_DENIED/,
      );
      // P0 #3 regression: non-existent child beneath a symlink escaping root MUST also be blocked.
      expect(() => resolvePathWithinRoot(spaceRoot, "link-out/not-created-yet/new-file.md")).toThrow(
        /WORKSPACE_PATH_ESCAPE_DENIED/,
      );

      // P1 #3 residual regression: dangling leaf symlink, dangling directory symlink, and symlink loop MUST all be blocked.
      symlinkSync(join(otherSpace, "pwn-does-not-exist.md"), join(spaceRoot, "dangling-leaf.md"));
      symlinkSync(join(otherSpace, "missing-dir"), join(spaceRoot, "dangling-dir"), "dir");
      symlinkSync(join(spaceRoot, "loop-b"), join(spaceRoot, "loop-a"));
      symlinkSync(join(spaceRoot, "loop-a"), join(spaceRoot, "loop-b"));

      expect(() => resolvePathWithinRoot(spaceRoot, "dangling-leaf.md")).toThrow(
        /WORKSPACE_PATH_ESCAPE_DENIED/,
      );
      expect(() => resolvePathWithinRoot(spaceRoot, "dangling-dir/sub/pwn.md")).toThrow(
        /WORKSPACE_PATH_ESCAPE_DENIED/,
      );
      expect(() => resolvePathWithinRoot(spaceRoot, "loop-a/file.md")).toThrow(
        /WORKSPACE_PATH_ESCAPE_DENIED/,
      );

      // Escaping symlinks are also excluded from workspace inspection results.
      const inspected = inspectWorkspaceRoot(spaceRoot);
      expect(inspected.candidates.map((c) => c.relativePath)).toEqual(["."]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
