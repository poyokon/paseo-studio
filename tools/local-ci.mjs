import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Allocates an ephemeral free localhost port so parallel local CI / preview runners
 * never collide on fixed ports.
 */
export function allocateDynamicPort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Failed to allocate dynamic TCP port"));
        return;
      }
      const { port } = address;
      server.close(() => resolvePort(port));
    });
  });
}

function hasCommit(repoDir, ref) {
  const res = spawnSync("git", ["-C", repoDir, "rev-parse", "--verify", "--quiet", ref], {
    encoding: "utf8",
  });
  return res.status === 0;
}

/**
 * Runs verification commands inside a detached temporary worktree of `ref` (default HEAD)
 * without touching or polluting the developer's active working tree.
 */
export async function runLocalCi({
  repoDir = process.cwd(),
  ref = "HEAD",
  commands = [
    ["npm", ["run", "typecheck"]],
    ["npm", ["run", "lint"]],
    ["npm", ["run", "test"]],
  ],
} = {}) {
  const absRepo = resolve(repoDir);
  if (!hasCommit(absRepo, ref)) {
    return {
      ok: false,
      skipped: true,
      reason: `NO_COMMIT_AT_REF:${ref}`,
      durationMs: 0,
      port: null,
      steps: [],
    };
  }

  const startedAt = Date.now();
  const port = await allocateDynamicPort();
  const worktreeParent = mkdtempSync(join(tmpdir(), "paseo-studio-ci-"));
  const worktreeDir = join(worktreeParent, "wt");
  const steps = [];

  try {
    execFileSync("git", ["-C", absRepo, "worktree", "add", "--detach", worktreeDir, ref], {
      stdio: "pipe",
    });

    const sourceNodeModules = join(absRepo, "node_modules");
    const targetNodeModules = join(worktreeDir, "node_modules");
    if (existsSync(sourceNodeModules) && !existsSync(targetNodeModules)) {
      symlinkSync(sourceNodeModules, targetNodeModules, "dir");
    }

    for (const [cmd, args] of commands) {
      const stepStart = Date.now();
      const result = spawnSync(cmd, args, {
        cwd: worktreeDir,
        encoding: "utf8",
        env: {
          ...process.env,
          PASEO_STUDIO_CI_PORT: String(port),
          CI: "true",
        },
      });
      steps.push({
        command: [cmd, ...args].join(" "),
        exitCode: result.status ?? 1,
        durationMs: Date.now() - stepStart,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
      });
      if (result.status !== 0) {
        return {
          ok: false,
          skipped: false,
          reason: `STEP_FAILED:${cmd}`,
          durationMs: Date.now() - startedAt,
          port,
          steps,
        };
      }
    }

    return {
      ok: true,
      skipped: false,
      reason: "PASSED",
      durationMs: Date.now() - startedAt,
      port,
      steps,
    };
  } finally {
    spawnSync("git", ["-C", absRepo, "worktree", "remove", "--force", worktreeDir], {
      stdio: "pipe",
    });
    rmSync(worktreeParent, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const refArgIdx = process.argv.indexOf("--ref");
  const ref = refArgIdx !== -1 && process.argv[refArgIdx + 1] ? process.argv[refArgIdx + 1] : "HEAD";
  const result = await runLocalCi({ repoDir: process.cwd(), ref });
  if (result.skipped) {
    console.error(`Local CI skipped (${result.reason}). Create an initial commit first or pass --ref.`);
    process.exit(2);
  }
  for (const step of result.steps) {
    console.log(`[local-ci] ${step.command} -> exit=${step.exitCode} (${step.durationMs}ms)`);
    if (step.exitCode !== 0) {
      if (step.stdout) console.error(step.stdout);
      if (step.stderr) console.error(step.stderr);
    }
  }
  if (!result.ok) {
    process.exit(1);
  }
  console.log(`Local CI passed on isolated worktree (port=${result.port}, total=${result.durationMs}ms)`);
}
