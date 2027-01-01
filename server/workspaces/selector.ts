import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

export type WorkspaceEntryKind = "git_root" | "git_subrepo" | "non_git";

export interface WorkspaceCandidate {
  relativePath: string;
  absolutePath: string;
  kind: WorkspaceEntryKind;
  hasGitDir: boolean;
}

export interface InspectWorkspaceRootResult {
  rootPath: string;
  rootKind: WorkspaceEntryKind;
  candidates: WorkspaceCandidate[];
}

function isGitDirectory(dirPath: string): boolean {
  return existsSync(join(dirPath, ".git"));
}

/**
 * Resolves the canonical path of `candidate` even when `candidate` does not exist yet
 * by walking up to the nearest existing ancestor, resolving its symlinks via `realpathSync`,
 * and re-attaching the remaining non-existent path suffix.
 */
function resolveRealPathAllowingMissing(candidate: string): string {
  const absCandidate = resolve(candidate);
  if (existsSync(absCandidate)) {
    return realpathSync(absCandidate);
  }
  const missingSegments: string[] = [];
  let cursor = absCandidate;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    missingSegments.unshift(relative(parent, cursor));
    cursor = parent;
  }
  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return resolve(realBase, ...missingSegments);
}

/**
 * Validates that `targetPath` resolves strictly inside `authorizedRoot` (blocking `..` and
 * symlink escapes outside the Space's authorized workspace root, including for not-yet-created files).
 */
export function resolvePathWithinRoot(authorizedRoot: string, targetPath: string): string {
  const realRoot = realpathSync(resolve(authorizedRoot));
  const candidate = resolve(realRoot, targetPath);
  const realTarget = resolveRealPathAllowingMissing(candidate);
  const rel = relative(realRoot, realTarget);
  if (
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith("../") ||
    resolve(realRoot, rel) !== realTarget
  ) {
    throw new Error("WORKSPACE_PATH_ESCAPE_DENIED");
  }
  return realTarget;
}

/**
 * Inspects a workspace root for #03 New Workspace selection:
 * detects whether the root is a single Git repo, a multi-subrepo directory, or a non-Git directory.
 */
export function inspectWorkspaceRoot(
  rootDir: string,
  options?: { maxDepth?: number },
): InspectWorkspaceRootResult {
  const realRoot = realpathSync(resolve(rootDir));
  const maxDepth = options?.maxDepth ?? 2;
  const rootHasGit = isGitDirectory(realRoot);
  const candidates: WorkspaceCandidate[] = [
    {
      relativePath: ".",
      absolutePath: realRoot,
      kind: rootHasGit ? "git_root" : "non_git",
      hasGitDir: rootHasGit,
    },
  ];

  const scan = (currentDir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (
        entry.name.startsWith(".") ||
        entry.name === "node_modules" ||
        entry.name === "dist" ||
        entry.name === "target"
      ) {
        continue;
      }
      const childPath = join(currentDir, entry.name);
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) {
        try {
          const resolvedChild = resolvePathWithinRoot(realRoot, childPath);
          isDir = statSync(resolvedChild).isDirectory();
        } catch {
          // Symlinks escaping root are ignored rather than exposed.
          continue;
        }
      }
      if (!isDir) continue;

      const relPath = relative(realRoot, childPath).split(sep).join("/");
      const childHasGit = isGitDirectory(childPath);
      if (childHasGit) {
        candidates.push({
          relativePath: relPath,
          absolutePath: childPath,
          kind: "git_subrepo",
          hasGitDir: true,
        });
      } else if (depth === 1 && !rootHasGit) {
        candidates.push({
          relativePath: relPath,
          absolutePath: childPath,
          kind: "non_git",
          hasGitDir: false,
        });
        scan(childPath, depth + 1);
      } else {
        scan(childPath, depth + 1);
      }
    }
  };

  scan(realRoot, 1);

  return {
    rootPath: realRoot,
    rootKind: rootHasGit ? "git_root" : "non_git",
    candidates: candidates.sort((a, b) =>
      a.relativePath === "." ? -1 : b.relativePath === "." ? 1 : a.relativePath.localeCompare(b.relativePath),
    ),
  };
}
