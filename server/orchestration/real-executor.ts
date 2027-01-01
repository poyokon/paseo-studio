import { observeHandle, waitWithHistory } from "../bots/session-history";
import { assertTaskOrigin, linkTask } from "../bots/thread-tasks";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { extname, join, resolve } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { execCommand } from "@getpaseo/plugin/server";
import { computeCandidateManifestHash } from "../../shared/studio";
import { createAuthorizationGrant } from "../auth/grants";
import type { StudioDatabase } from "../db/client";
import {
  createMilestoneDecisionBrief,
  executeAuthorizedDelivery,
  registerMilestonePreview,
} from "../delivery/preview-and-release";
import {
  type DeliveryAdapterKind,
  listLatestProjectDocuments,
  listProjectRepoBindings,
} from "../projects/service";
import { type CheckExecutionOutput, runCandidateDeterministicGate } from "../qa/gates";
import { assertSpaceOperational, listAuthorizedSpaces } from "../spaces/service";
import { resolvePathWithinRoot } from "../workspaces/selector";
import {
  evaluateWorktreeCleanup,
  upsertWorktreeInventory,
} from "../workspaces/worktrees";
import { startMilestoneExecution } from "./factory";
import { claimExecutionRun, recoverInFlightRuns, transitionExecutionRun } from "./idempotency";

export interface RealRunSnapshot {
  runId: string;
  spaceId: string;
  projectId: string;
  milestoneId: string;
  repoBindingId: string;
  worktreeId: string;
  worktreePath: string;
  branchName: string;
  baseSha: string;
  candidateSha: string | null;
  candidateManifestHash: string | null;
  fencingToken: number;
  agentId: string | null;
  provider: string;
  stage: "worktree" | "coding" | "verifying" | "preview" | "awaiting_decision" | "delivered" | "failed";
  status: "running" | "completed" | "failed";
  changedFiles: string[];
  previewUrl: string | null;
  previewPort: number | null;
  briefId: string | null;
  passedArtifacts: number;
  failedArtifacts: number;
  error: string | null;
  startedAt: string;
  updatedAt: string;
}

export interface DispatchRealMilestoneInput {
  parentThreadId?: string;
  spaceId: string;
  projectId: string;
  milestoneId: string;
  authorityUserId: string;
  provider: string;
  modeId?: string;
  thinkingOptionId?: string;
  taskPrompt?: string;
  agentTimeoutMs?: number;
}

export interface RealAgentSession {
  agentId: string;
  cumulativeUsage?: ReturnType<typeof observeHandle>["cumulativeUsage"];
  lastUsage?: ReturnType<typeof observeHandle>["lastUsage"];
  readActivity?: ReturnType<typeof observeHandle>["readActivity"];
  waitForFinish: (timeoutMs?: number) => Promise<{
    status: string;
    lastMessage?: string | null;
    error?: string | null;
  }>;
  archive: () => Promise<void>;
}

export interface ArgvCheckSpec {
  command: string;
  args: string[];
  label: string;
}

export interface RealExecutorDeps {
  execGit?: (args: string[], cwd: string) => Promise<{ stdout: string; stderr: string }>;
  execArgvCheck?: (
    spec: ArgvCheckSpec,
    cwd: string,
  ) => Promise<{ exitCode: number; stdout: string; stderr: string; durationMs: number }>;
  spawnAgent?: (params: {
    paseo: PaseoApi;
    cwd: string;
    provider: string;
    modeId?: string;
    thinkingOptionId?: string;
    title: string;
    prompt: string;
    labels: Record<string, string>;
    metadata: Record<string, string>;
  }) => Promise<RealAgentSession>;
}

interface RawPersistedRunRow {
  run_id: string;
  space_id: string;
  project_id: string;
  milestone_id: string;
  repo_binding_id: string;
  worktree_id: string;
  worktree_path: string;
  branch_name: string;
  base_sha: string;
  candidate_sha: string | null;
  candidate_manifest_hash: string | null;
  fencing_token: number;
  agent_id: string | null;
  provider: string;
  stage: RealRunSnapshot["stage"];
  status: RealRunSnapshot["status"];
  changed_files_json: string;
  preview_url: string | null;
  preview_port: number | null;
  brief_id: string | null;
  passed_artifacts: number;
  failed_artifacts: number;
  error: string | null;
  started_at: string;
  updated_at: string;
}

const SAFE_SPACE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SAFE_GIT_BRANCH_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;

const PREVIEW_SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'self'; script-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
} as const;

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
};

function assertSafeSpaceId(spaceId: string): void {
  if (!SAFE_SPACE_ID_RE.test(spaceId)) {
    throw new Error("INVALID_SPACE_ID");
  }
}

export function assertSafeGitBranchName(branch: string): string {
  const trimmed = branch.trim();
  if (
    !SAFE_GIT_BRANCH_RE.test(trimmed) ||
    trimmed.startsWith("-") ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.includes("@{") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock")
  ) {
    throw new Error(`INVALID_GIT_BRANCH:${trimmed}`);
  }
  return trimmed;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function mapPersistedRun(row: RawPersistedRunRow): RealRunSnapshot {
  return {
    runId: row.run_id,
    spaceId: row.space_id,
    projectId: row.project_id,
    milestoneId: row.milestone_id,
    repoBindingId: row.repo_binding_id,
    worktreeId: row.worktree_id,
    worktreePath: row.worktree_path,
    branchName: row.branch_name,
    baseSha: row.base_sha,
    candidateSha: row.candidate_sha,
    candidateManifestHash: row.candidate_manifest_hash,
    fencingToken: Number(row.fencing_token),
    agentId: row.agent_id,
    provider: row.provider,
    stage: row.stage,
    status: row.status,
    changedFiles: JSON.parse(row.changed_files_json) as string[],
    previewUrl: row.preview_url,
    previewPort: row.preview_port === null ? null : Number(row.preview_port),
    briefId: row.brief_id,
    passedArtifacts: Number(row.passed_artifacts ?? 0),
    failedArtifacts: Number(row.failed_artifacts ?? 0),
    error: row.error,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
  };
}

async function defaultExecGit(args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  return execCommand("git", args, { cwd, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
}

/**
 * Executes repository checks directly via argv arrays without invoking a shell (`sh -lc`).
 */
async function defaultExecArgvCheck(
  spec: ArgvCheckSpec,
  cwd: string,
): Promise<{ exitCode: number; stdout: string; stderr: string; durationMs: number }> {
  const t0 = Date.now();
  try {
    const res = await execCommand(spec.command, spec.args, {
      cwd,
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return {
      exitCode: 0,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs: Math.max(1, Date.now() - t0),
    };
  } catch (error) {
    const err = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      exitCode: typeof err.code === "number" ? err.code : 1,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? err.message ?? "Command failed"),
      durationMs: Math.max(1, Date.now() - t0),
    };
  }
}

async function defaultSpawnAgent(params: {
  paseo: PaseoApi;
  cwd: string;
  provider: string;
  modeId?: string;
  thinkingOptionId?: string;
  title: string;
  prompt: string;
  labels: Record<string, string>;
  metadata: Record<string, string>;
}): Promise<RealAgentSession> {
  const handle = await params.paseo.agents.create({
    cwd: params.cwd,
    config: {
      provider: params.provider,
      ...(params.modeId ? { modeId: params.modeId } : {}),
      ...(params.thinkingOptionId ? { thinkingOptionId: params.thinkingOptionId } : {}),
    },
    title: params.title,
    prompt: params.prompt,
    background: true,
    labels: params.labels,
    metadata: params.metadata,
  });

  return {
    agentId: handle.id,
    ...observeHandle(handle),
    waitForFinish: async (timeoutMs?: number) => {
      const result = await handle.waitForFinish(timeoutMs ?? 240_000);
      return {
        status: result.status,
        lastMessage: result.lastMessage ?? null,
        error: result.error ?? null,
      };
    },
    archive: async () => {
      await handle.archive();
    },
  };
}

function detectRepoCheckSpecs(worktreePath: string): {
  lintSpec: ArgvCheckSpec;
  testSpec: ArgvCheckSpec;
} {
  let pkgScripts: Record<string, string> = {};
  const pkgPath = join(worktreePath, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
      };
      pkgScripts = parsed.scripts ?? {};
    } catch {
      pkgScripts = {};
    }
  }

  const lintSpec: ArgvCheckSpec = pkgScripts.lint
    ? { command: "npm", args: ["run", "lint"], label: "npm run lint" }
    : { command: "git", args: ["diff", "--check", "HEAD~1..HEAD"], label: "git diff --check" };

  const testSpec: ArgvCheckSpec = pkgScripts.test
    ? { command: "npm", args: ["test"], label: "npm test" }
    : { command: "node", args: ["--version"], label: "node --version" };

  return { lintSpec, testSpec };
}

function estimateExecutedTests(output: string): number {
  const passMatch = output.match(/# pass\s+(\d+)/i);
  if (passMatch?.[1]) return Number(passMatch[1]);
  const vitestMatch = output.match(/Tests\s+(\d+)\s+passed/i);
  if (vitestMatch?.[1]) return Number(vitestMatch[1]);
  const okLines = output
    .split("\n")
    .filter((line) => /^\s*(?:ok \d+|✓|✔|PASS\b)/.test(line)).length;
  return Math.max(1, okLines);
}

/**
 * Computes net test assertion delta across test files in a unified diff so silent test deletion
 * is caught by `evaluateAssertionDeltaGate` during real execution.
 */
export function computeAssertionDeltaFromDiff(diffText: string): number {
  const isTestFile = (filePath: string): boolean =>
    /(?:^|\/)(?:tests?\/|.*\.(?:test|spec)\.[cm]?[jt]sx?$)/i.test(filePath);

  let oldFilePath = "";
  let inTestFile = false;
  let added = 0;
  let removed = 0;
  const assertionRe = /\b(?:assert(?:\.[a-zA-Z]+)?|expect|test|it)\s*\(/g;

  for (const line of diffText.split("\n")) {
    if (line.startsWith("--- a/")) {
      oldFilePath = line.slice(6).trim();
      inTestFile = false;
      continue;
    }
    if (line.startsWith("--- /dev/null")) {
      oldFilePath = "";
      inTestFile = false;
      continue;
    }
    if (line.startsWith("+++ b/")) {
      const filePath = line.slice(6).trim();
      inTestFile = isTestFile(filePath);
      continue;
    }
    if (line.startsWith("+++ /dev/null")) {
      inTestFile = oldFilePath.length > 0 && isTestFile(oldFilePath);
      continue;
    }
    if (!inTestFile || line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) {
      added += (line.slice(1).match(assertionRe) ?? []).length;
    } else if (line.startsWith("-")) {
      removed += (line.slice(1).match(assertionRe) ?? []).length;
    }
  }
  return added - removed;
}

interface ActivePreviewServer {
  server: Server;
  url: string;
  port: number;
}

async function startWorktreePreviewServer(params: {
  worktreePath: string;
  commitSha: string;
  branchName: string;
  changedFiles: string[];
}): Promise<ActivePreviewServer> {
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/health") {
      res.writeHead(200, {
        ...PREVIEW_SECURITY_HEADERS,
        "content-type": "application/json; charset=utf-8",
      });
      res.end(
        JSON.stringify({
          ok: true,
          commitSha: params.commitSha,
          branchName: params.branchName,
          changedFiles: params.changedFiles,
        }),
      );
      return;
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(reqUrl.pathname);
    } catch {
      res.writeHead(400, { ...PREVIEW_SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }

    const segments = decodedPath.split("/").filter(Boolean);
    // Block all dotfiles / dot-directories (.git, .env, .ssh, etc.) and path traversal segments.
    if (segments.some((seg) => seg.startsWith(".") || seg.includes("\\") || seg.includes("\0"))) {
      res.writeHead(403, { ...PREVIEW_SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    const isRoot = segments.length === 0;
    const relPath = isRoot ? "index.html" : segments.join("/");
    try {
      const target = resolvePathWithinRoot(params.worktreePath, relPath);
      if (existsSync(target) && statSync(target).isFile()) {
        const mime = MIME_BY_EXT[extname(target)] ?? "application/octet-stream";
        res.writeHead(200, { ...PREVIEW_SECURITY_HEADERS, "content-type": mime });
        res.end(readFileSync(target));
        return;
      }
    } catch {
      res.writeHead(403, { ...PREVIEW_SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    if (!isRoot) {
      res.writeHead(404, { ...PREVIEW_SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    res.writeHead(200, {
      ...PREVIEW_SECURITY_HEADERS,
      "content-type": "text/html; charset=utf-8",
    });
    res.end(
      `<!doctype html><html><body><h1>Studio Preview</h1><p>Commit: ${escapeHtml(params.commitSha)}</p><p>Branch: ${escapeHtml(params.branchName)}</p><p>Files: ${escapeHtml(params.changedFiles.join(", "))}</p></body></html>`,
    );
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("PREVIEW_PORT_BIND_FAILED");
  }

  return {
    server,
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
  };
}

export class StudioRealExecutor {
  private readonly studioDb: StudioDatabase;
  private readonly worktreesBaseDir: string;
  private readonly authorizedRepoRoots: readonly string[] | null;
  private readonly execGit: NonNullable<RealExecutorDeps["execGit"]>;
  private readonly execArgvCheck: NonNullable<RealExecutorDeps["execArgvCheck"]>;
  private readonly spawnAgent: NonNullable<RealExecutorDeps["spawnAgent"]>;

  private readonly previews = new Map<string, ActivePreviewServer>();
  private readonly sessions = new Map<string, RealAgentSession>();
  private readonly backgroundTasks = new Map<string, Promise<void>>();
  private readonly repoMergeLocks = new Map<string, Promise<void>>();
  private closed = false;

  public constructor(options: {
    studioDb: StudioDatabase;
    worktreesBaseDir: string;
    authorizedRepoRoots?: readonly string[];
    deps?: RealExecutorDeps;
  }) {
    this.studioDb = options.studioDb;
    this.worktreesBaseDir = resolve(options.worktreesBaseDir);
    mkdirSync(this.worktreesBaseDir, { recursive: true });
    this.authorizedRepoRoots = options.authorizedRepoRoots
      ? options.authorizedRepoRoots.map((r) => realpathSync(resolve(r)))
      : null;
    this.execGit = options.deps?.execGit ?? defaultExecGit;
    this.execArgvCheck = options.deps?.execArgvCheck ?? defaultExecArgvCheck;
    this.spawnAgent = options.deps?.spawnAgent ?? defaultSpawnAgent;
  }

  private persistRun(snapshot: RealRunSnapshot): void {
    this.studioDb.db
      .prepare(
        `INSERT INTO real_execution_state (
          run_id, space_id, project_id, milestone_id, repo_binding_id,
          worktree_id, worktree_path, branch_name, base_sha,
          candidate_sha, candidate_manifest_hash, fencing_token,
          agent_id, provider, stage, status, changed_files_json,
          preview_url, preview_port, brief_id, passed_artifacts,
          failed_artifacts, error, started_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(space_id, run_id) DO UPDATE SET
          candidate_sha = excluded.candidate_sha,
          candidate_manifest_hash = excluded.candidate_manifest_hash,
          agent_id = excluded.agent_id,
          stage = excluded.stage,
          status = excluded.status,
          changed_files_json = excluded.changed_files_json,
          preview_url = excluded.preview_url,
          preview_port = excluded.preview_port,
          brief_id = excluded.brief_id,
          passed_artifacts = excluded.passed_artifacts,
          failed_artifacts = excluded.failed_artifacts,
          error = excluded.error,
          updated_at = excluded.updated_at`,
      )
      .run(
        snapshot.runId,
        snapshot.spaceId,
        snapshot.projectId,
        snapshot.milestoneId,
        snapshot.repoBindingId,
        snapshot.worktreeId,
        snapshot.worktreePath,
        snapshot.branchName,
        snapshot.baseSha,
        snapshot.candidateSha,
        snapshot.candidateManifestHash,
        snapshot.fencingToken,
        snapshot.agentId,
        snapshot.provider,
        snapshot.stage,
        snapshot.status,
        JSON.stringify(snapshot.changedFiles),
        snapshot.previewUrl,
        snapshot.previewPort,
        snapshot.briefId,
        snapshot.passedArtifacts,
        snapshot.failedArtifacts,
        snapshot.error,
        snapshot.startedAt,
        snapshot.updatedAt,
      );
  }

  /**
   * Reconciles in-flight runs across all host-owned Spaces after plugin reload or process restart.
   * - Runs already completed to `awaiting_decision` (no external delivery started yet) stay
   *   deliverable after reload, with only their expired in-process preview URL cleared.
   * - Paused Spaces are converged safely without blocking or crashing other Spaces on boot.
   */
  public recoverOnStartup(): {
    keptAwaitingDecision: string[];
    markedFailed: string[];
    markedExternalUnknown: string[];
    failedSpaceIds: string[];
  } {
    const keptAwaitingDecision: string[] = [];
    const markedFailed: string[] = [];
    const markedExternalUnknown: string[] = [];
    const failedSpaceIds: string[] = [];
    const spaces = listAuthorizedSpaces(this.studioDb);
    const now = new Date().toISOString();

    for (const space of spaces) {
      try {
        const awaitingRows = this.studioDb.db
          .prepare(
            `SELECT run_id FROM real_execution_state
             WHERE space_id = ? AND stage = 'awaiting_decision' AND status = 'completed'`,
          )
          .all(space.id) as Array<{ run_id: string }>;
        const awaitingIds = new Set(awaitingRows.map((r) => r.run_id));

        const outcome = recoverInFlightRuns(this.studioDb, {
          spaceId: space.id,
          isWorkerAlive: (run) =>
            this.backgroundTasks.has(run.id) ||
            (awaitingIds.has(run.id) && !run.externalActionKey),
        });

        for (const runId of outcome.keptRunning) {
          if (awaitingIds.has(runId)) {
            keptAwaitingDecision.push(runId);
            this.studioDb.db
              .prepare(
                `UPDATE real_execution_state
                 SET preview_url = NULL, preview_port = NULL, updated_at = ?
                 WHERE space_id = ? AND run_id = ?`,
              )
              .run(now, space.id, runId);
          }
        }

        markedFailed.push(...outcome.markedFailed);
        markedExternalUnknown.push(...outcome.markedExternalUnknown);

        for (const runId of outcome.markedFailed) {
          this.studioDb.db
            .prepare(
              `UPDATE real_execution_state
               SET status = 'failed', stage = 'failed', error = COALESCE(error, 'INTERRUPTED_BY_RESTART'),
                   preview_url = NULL, preview_port = NULL, updated_at = ?
               WHERE space_id = ? AND run_id = ? AND status = 'running'`,
            )
            .run(now, space.id, runId);
        }

        for (const runId of outcome.markedExternalUnknown) {
          this.studioDb.db
            .prepare(
              `UPDATE real_execution_state
               SET status = 'failed', stage = 'failed', error = 'EXTERNAL_OUTCOME_UNKNOWN_AFTER_RESTART',
                   preview_url = NULL, preview_port = NULL, updated_at = ?
               WHERE space_id = ? AND run_id = ?`,
            )
            .run(now, space.id, runId);
        }
      } catch {
        // Isolate per-Space startup recovery errors so one damaged Space never takes down healthy Spaces.
        failedSpaceIds.push(space.id);
      }
    }

    return { keptAwaitingDecision, markedFailed, markedExternalUnknown, failedSpaceIds };
  }

  public grantDeliveryAuthorization(input: {
    spaceId: string;
    projectId: string;
    principalId: string;
    ttlMinutes?: number;
  }): { grantId: string; expiresAt: string } {
    const space = assertSpaceOperational(this.studioDb, input.spaceId);
    if (
      space.authorityPolicy.releasePrincipals.length > 0 &&
      !space.authorityPolicy.releasePrincipals.includes(input.principalId)
    ) {
      throw new Error(`RELEASE_AUTHORITY_DENIED:${input.principalId}`);
    }
    const grantId = `grant_deliver_${randomUUID().slice(0, 10)}`;
    const ttlMinutes = Math.min(60, Math.max(1, input.ttlMinutes ?? 10));
    const expiresAt = new Date(Date.now() + ttlMinutes * 60_000).toISOString();
    createAuthorizationGrant(this.studioDb, {
      id: grantId,
      spaceId: input.spaceId,
      principalId: input.principalId,
      resourceRef: input.projectId,
      actions: ["deliver"],
      authVersion: 1,
      expiresAt,
    });
    return { grantId, expiresAt };
  }

  public bindProjectRepository(input: {
    id: string;
    spaceId: string;
    projectId: string;
    repoSlug: string;
    localPath: string;
    defaultBranch?: string;
    deliveryAdapter?: DeliveryAdapterKind;
  }): { id: string; repoSlug: string; localPath: string; defaultBranch: string } {
    assertSpaceOperational(this.studioDb, input.spaceId);
    assertSafeSpaceId(input.spaceId);

    const candidatePath = resolve(input.localPath);
    if (!existsSync(candidatePath)) {
      throw new Error(`REPO_PATH_NOT_FOUND:${candidatePath}`);
    }
    const resolvedPath = realpathSync(candidatePath);
    if (this.authorizedRepoRoots) {
      const withinAny = this.authorizedRepoRoots.some((root) => {
        try {
          resolvePathWithinRoot(root, resolvedPath);
          return true;
        } catch {
          return false;
        }
      });
      if (!withinAny) {
        throw new Error("REPO_PATH_OUTSIDE_AUTHORIZED_ROOTS");
      }
    }

    if (!existsSync(join(resolvedPath, ".git"))) {
      throw new Error(`NOT_A_GIT_REPOSITORY:${resolvedPath}`);
    }

    const defaultBranch = assertSafeGitBranchName(input.defaultBranch ?? "main");
    const deliveryAdapter = input.deliveryAdapter ?? "direct_merge";
    const now = new Date().toISOString();

    this.studioDb.db
      .prepare(
        `INSERT INTO project_repo_bindings (
          id, space_id, project_id, repo_slug, local_path, default_branch,
          delivery_adapter, export_docs_enabled, export_docs_path, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)
        ON CONFLICT(space_id, id) DO UPDATE SET
          repo_slug = excluded.repo_slug,
          local_path = excluded.local_path,
          default_branch = excluded.default_branch,
          delivery_adapter = excluded.delivery_adapter`,
      )
      .run(
        input.id,
        input.spaceId,
        input.projectId,
        input.repoSlug,
        resolvedPath,
        defaultBranch,
        deliveryAdapter,
        now,
      );

    return {
      id: input.id,
      repoSlug: input.repoSlug,
      localPath: resolvedPath,
      defaultBranch,
    };
  }

  public listRunsForSpace(spaceId: string): RealRunSnapshot[] {
    const rows = this.studioDb.db
      .prepare(
        `SELECT * FROM real_execution_state
         WHERE space_id = ?
         ORDER BY started_at DESC`,
      )
      .all(spaceId) as unknown as RawPersistedRunRow[];
    return rows.map(mapPersistedRun);
  }

  public getRun(spaceId: string, runId: string): RealRunSnapshot | null {
    const row = this.studioDb.db
      .prepare(
        `SELECT * FROM real_execution_state
         WHERE space_id = ? AND run_id = ?`,
      )
      .get(spaceId, runId) as unknown as RawPersistedRunRow | undefined;
    return row ? mapPersistedRun(row) : null;
  }

  public async waitForRunCompletion(runId: string): Promise<void> {
    const task = this.backgroundTasks.get(runId);
    if (task) {
      await task;
    }
  }

  private assertRunStillActiveAndAligned(
    spaceId: string,
    projectId: string,
    runId: string,
    fencingToken: number,
    expectedBaselineRevisionId: string,
  ): void {
    assertSpaceOperational(this.studioDb, spaceId);

    const runRow = this.studioDb.db
      .prepare(
        `SELECT status, fencing_token FROM execution_runs
         WHERE space_id = ? AND id = ?`,
      )
      .get(spaceId, runId) as { status: string; fencing_token: number } | undefined;

    if (!runRow) {
      throw new Error("RUN_NOT_FOUND");
    }
    if (runRow.status !== "running") {
      throw new Error(`RUN_NO_LONGER_ACTIVE:${runRow.status}`);
    }
    if (runRow.fencing_token !== fencingToken) {
      throw new Error("STALE_FENCING_TOKEN");
    }

    const projectRow = this.studioDb.db
      .prepare(
        `SELECT execution_baseline_revision_id FROM projects
         WHERE space_id = ? AND id = ?`,
      )
      .get(spaceId, projectId) as { execution_baseline_revision_id: string | null } | undefined;

    if (!projectRow || projectRow.execution_baseline_revision_id !== expectedBaselineRevisionId) {
      throw new Error("BASELINE_DRIFTED_MID_RUN");
    }
  }

  private async rollbackWorktree(params: {
    repoLocalPath: string;
    worktreePath: string;
    branchName: string;
    spaceId: string;
    worktreeId: string;
    inventoryRecorded: boolean;
  }): Promise<void> {
    try {
      await this.execGit(["worktree", "remove", "--force", params.worktreePath], params.repoLocalPath);
    } catch {
      this.cleanupWorktreePathIfExists(params.worktreePath);
    }
    try {
      await this.execGit(["branch", "-D", params.branchName], params.repoLocalPath);
    } catch {
      // Ignore if branch was already deleted or never created.
    }
    if (params.inventoryRecorded) {
      try {
        this.studioDb.db
          .prepare(
            "UPDATE workspace_worktrees SET status = 'cleaned', updated_at = ? WHERE space_id = ? AND id = ?",
          )
          .run(new Date().toISOString(), params.spaceId, params.worktreeId);
      } catch {
        // Ignore cleanup inventory update errors.
      }
    }
  }

  /**
   * Prepares an isolated Git worktree, claims a fenced ExecutionRun, persists state, dispatches
   * a real Paseo coding Agent, and returns immediately while background verification runs.
   */
  public async dispatchMilestoneExecution(
    paseo: PaseoApi,
    input: DispatchRealMilestoneInput,
  ): Promise<RealRunSnapshot> {
    assertSpaceOperational(this.studioDb, input.spaceId);
    assertSafeSpaceId(input.spaceId);

    assertTaskOrigin(this.studioDb, input);
    const project = this.studioDb.db
      .prepare(
        `SELECT id, title, execution_baseline_revision_id
         FROM projects
         WHERE space_id = ? AND id = ?`,
      )
      .get(input.spaceId, input.projectId) as
      | { id: string; title: string; execution_baseline_revision_id: string | null }
      | undefined;

    if (!project) {
      throw new Error(`PROJECT_NOT_FOUND:${input.projectId}`);
    }
    if (!project.execution_baseline_revision_id) {
      throw new Error("NO_FROZEN_EXECUTION_BASELINE");
    }

    const milestone = this.studioDb.db
      .prepare(
        `SELECT id, title FROM milestones
         WHERE space_id = ? AND project_id = ? AND id = ?`,
      )
      .get(input.spaceId, input.projectId, input.milestoneId) as
      | { id: string; title: string }
      | undefined;

    if (!milestone) {
      throw new Error(`MILESTONE_NOT_FOUND:${input.milestoneId}`);
    }

    const bindings = listProjectRepoBindings(this.studioDb, {
      spaceId: input.spaceId,
      projectId: input.projectId,
    });
    const primaryRepo = bindings[0];
    if (!primaryRepo) {
      throw new Error("NO_BOUND_REPOSITORY_FOR_PROJECT");
    }
    if (!existsSync(join(primaryRepo.localPath, ".git"))) {
      throw new Error(`BOUND_REPO_INVALID:${primaryRepo.localPath}`);
    }

    const safeDefaultBranch = assertSafeGitBranchName(primaryRepo.defaultBranch);
    const baseRev = await this.execGit(["rev-parse", "--verify", `refs/heads/${safeDefaultBranch}`], primaryRepo.localPath);
    const baseSha = baseRev.stdout.trim();

    const shortId = randomUUID().slice(0, 8);
    const runId = `run_${shortId}`;
    const worktreeId = `wt_${shortId}`;
    const safeMilestone = input.milestoneId.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 28);
    const branchName = assertSafeGitBranchName(`studio/${safeMilestone}-${shortId}`);

    const spaceWorktreeDir = resolvePathWithinRoot(this.worktreesBaseDir, input.spaceId);
    mkdirSync(spaceWorktreeDir, { recursive: true });
    const worktreePath = resolvePathWithinRoot(this.worktreesBaseDir, join(input.spaceId, runId));

    await this.execGit(
      ["worktree", "add", "-b", branchName, "--", worktreePath, baseSha],
      primaryRepo.localPath,
    );

    let pending: RealRunSnapshot | undefined;
    let inventoryRecorded = false;
    let claimedRun: { id: string; fencingToken: number } | null = null;
    try {
      assertSpaceOperational(this.studioDb, input.spaceId);
      assertTaskOrigin(this.studioDb, input);
      if (input.parentThreadId && !this.studioDb.db.prepare(
        `SELECT id FROM milestones WHERE space_id = ? AND project_id = ? AND id = ?
          AND execution_baseline_revision_id = ? AND status = 'planned'`,
      ).get(input.spaceId, input.projectId, input.milestoneId, project.execution_baseline_revision_id)) {
        throw new Error("MILESTONE_NOT_PLANNED");
      }
      upsertWorktreeInventory(this.studioDb, {
        id: worktreeId,
        spaceId: input.spaceId,
        projectId: input.projectId,
        repoBindingId: primaryRepo.id,
        hostId: this.studioDb.hostId,
        branchName,
        path: worktreePath,
        diskBytes: 0,
        dirty: false,
        merged: false,
        activePreview: false,
      });
      inventoryRecorded = true;

      const claimed = claimExecutionRun(this.studioDb, {
        id: runId,
        spaceId: input.spaceId,
        projectId: input.projectId,
        milestoneId: input.milestoneId,
        executionBaselineRevisionId: project.execution_baseline_revision_id,
        stage: "implement_and_verify",
        targetKey: `${input.milestoneId}:${shortId}`,
        attemptNo: 1,
        requestId: `req_${runId}`,
        commitShaByRepo: { [primaryRepo.id]: baseSha },
      });

      if (claimed.outcome !== "claimed") {
        throw new Error(`RUN_CLAIM_UNEXPECTED:${claimed.outcome}`);
      }
      claimedRun = { id: claimed.run.id, fencingToken: claimed.run.fencingToken };

      startMilestoneExecution(this.studioDb, {
        spaceId: input.spaceId,
        projectId: input.projectId,
        milestoneId: input.milestoneId,
      });

      const docs = listLatestProjectDocuments(this.studioDb, {
        spaceId: input.spaceId,
        projectId: input.projectId,
      });
      const specBlock = docs
        .map((doc) => `### [${doc.kind} v${doc.version} (${doc.status})]\n${doc.content}`)
        .join("\n\n");

      const prompt = [
        `You are executing a Paseo Studio Milestone in an isolated Git worktree.`,
        `Project: ${project.title}`,
        `Milestone: ${milestone.title}`,
        `Frozen Execution Baseline: ${project.execution_baseline_revision_id}`,
        `Branch: ${branchName} (base ${baseSha.slice(0, 12)})`,
        "",
        "## Frozen Specification",
        specBlock || "(No specification documents attached)",
        "",
        ...(input.taskPrompt ? ["## Additional Task Instructions", input.taskPrompt, ""] : []),
        "## Hard Rules",
        "- Edit files ONLY inside this worktree directory.",
        "- Do NOT remove or weaken existing test assertions.",
        "- Run the repository's lint and test commands before finishing.",
        "- Keep changes minimal, clean, and directly aligned with the frozen specification.",
      ].join("\n");

      const now = new Date().toISOString();
      const snapshot: RealRunSnapshot = {
        runId,
        spaceId: input.spaceId,
        projectId: input.projectId,
        milestoneId: input.milestoneId,
        repoBindingId: primaryRepo.id,
        worktreeId,
        worktreePath,
        branchName,
        baseSha,
        candidateSha: null,
        candidateManifestHash: null,
        fencingToken: claimed.run.fencingToken,
        agentId: null,
        provider: input.provider,
        stage: "worktree",
        status: "running",
        changedFiles: [],
        previewUrl: null,
        previewPort: null,
        briefId: null,
        passedArtifacts: 0,
        failedArtifacts: 0,
        error: null,
        startedAt: now,
        updatedAt: now,
      };
      this.studioDb.transaction(() => {
        this.persistRun(snapshot);
        if (input.parentThreadId) linkTask(this.studioDb, input.spaceId, input.parentThreadId, { runId }, now);
      });
      pending = snapshot;
      const session = await this.spawnAgent({
        paseo,
        cwd: worktreePath,
        provider: input.provider,
        modeId: input.modeId,
        thinkingOptionId: input.thinkingOptionId,
        title: `Studio｜${project.title} · ${milestone.title}`,
        prompt,
        labels: {
          "studio.spaceId": input.spaceId,
          "studio.runId": runId,
          "studio.milestoneId": input.milestoneId,
        },
        metadata: {
          "paseo-studio.spaceId": input.spaceId,
          "paseo-studio.projectId": input.projectId,
          "paseo-studio.milestoneId": input.milestoneId,
          "paseo-studio.runId": runId,
          "paseo-studio.baselineRevisionId": project.execution_baseline_revision_id,
        },
      });
      this.sessions.set(runId, session);

      snapshot.agentId = session.agentId;
      snapshot.stage = "coding";
      snapshot.updatedAt = new Date().toISOString();
      this.persistRun(snapshot);

      const bgPromise = this.completeInBackground({
        parentThreadId: input.parentThreadId,
        snapshot,
        session,
        repoBindingId: primaryRepo.id,
        baselineRevisionId: project.execution_baseline_revision_id,
        milestoneTitle: milestone.title,
        authorityUserId: input.authorityUserId,
        agentTimeoutMs: input.agentTimeoutMs,
      });
      this.backgroundTasks.set(runId, bgPromise);

      return { ...snapshot };
    } catch (error) {
      if (pending && !this.closed) {
        try {
          this.persistRun({
            ...pending, stage: "failed", status: "failed",
            error: error instanceof Error ? error.message : String(error),
            updatedAt: new Date().toISOString(),
          });
        } catch {
          // A storage failure must not prevent the claim and worktree rollback below.
        }
      }
      if (claimedRun) {
        try {
          transitionExecutionRun(this.studioDb, {
            spaceId: input.spaceId,
            runId: claimedRun.id,
            expectedFencingToken: claimedRun.fencingToken,
            nextStatus: "failed",
            endedAt: new Date().toISOString(),
          });
        } catch {
          // Ignore secondary transition failure on setup rollback.
        }
      }
      await this.rollbackWorktree({
        repoLocalPath: primaryRepo.localPath,
        worktreePath,
        branchName,
        spaceId: input.spaceId,
        worktreeId,
        inventoryRecorded,
      });
      throw error;
    }
  }

  private async completeInBackground(params: {
    parentThreadId?: string;
    snapshot: RealRunSnapshot;
    session: RealAgentSession;
    repoBindingId: string;
    baselineRevisionId: string;
    milestoneTitle: string;
    authorityUserId: string;
    agentTimeoutMs?: number;
  }): Promise<void> {
    const { snapshot } = params;
    const persist = () => {
      snapshot.updatedAt = new Date().toISOString();
      if (!this.closed) {
        this.persistRun(snapshot);
      }
    };

    try {
      const waitRes = await waitWithHistory(this.studioDb, params.session, params.agentTimeoutMs ?? 240_000,
        params.parentThreadId ? {spaceId: snapshot.spaceId, threadId: params.parentThreadId,
          key: snapshot.runId, worker: true, closed: () => this.closed} : undefined);
      if (this.closed) return;

      this.assertRunStillActiveAndAligned(
        snapshot.spaceId,
        snapshot.projectId,
        snapshot.runId,
        snapshot.fencingToken,
        params.baselineRevisionId,
      );

      if (waitRes.status === "error" || waitRes.error) {
        throw new Error(`AGENT_FAILED:${waitRes.error ?? waitRes.status}`);
      }

      const statusRes = await this.execGit(["status", "--porcelain"], snapshot.worktreePath);
      if (statusRes.stdout.trim().length > 0) {
        await this.execGit(["add", "-A"], snapshot.worktreePath);
        await this.execGit(
          [
            "-c",
            "user.name=Paseo Studio",
            "-c",
            "user.email=studio@local.invalid",
            "commit",
            "-m",
            `feat(studio): implement ${params.milestoneTitle}`,
          ],
          snapshot.worktreePath,
        );
      }

      const headRes = await this.execGit(["rev-parse", "HEAD"], snapshot.worktreePath);
      const candidateSha = headRes.stdout.trim();
      if (candidateSha === snapshot.baseSha) {
        throw new Error("NO_CODE_CHANGES_PRODUCED");
      }

      const diffNamesRes = await this.execGit(
        ["diff", "--name-only", `${snapshot.baseSha}..${candidateSha}`],
        snapshot.worktreePath,
      );
      const changedFiles = diffNamesRes.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);

      const fullDiffRes = await this.execGit(
        ["diff", "-U0", `${snapshot.baseSha}..${candidateSha}`],
        snapshot.worktreePath,
      );
      const assertionDelta = computeAssertionDeltaFromDiff(fullDiffRes.stdout);

      const commitShaByRepo = { [params.repoBindingId]: candidateSha };
      const manifestHash = computeCandidateManifestHash(commitShaByRepo);

      this.assertRunStillActiveAndAligned(
        snapshot.spaceId,
        snapshot.projectId,
        snapshot.runId,
        snapshot.fencingToken,
        params.baselineRevisionId,
      );

      snapshot.candidateSha = candidateSha;
      snapshot.candidateManifestHash = manifestHash;
      snapshot.changedFiles = changedFiles;
      snapshot.stage = "verifying";
      persist();

      this.studioDb.db
        .prepare(
          `UPDATE execution_runs
           SET commit_sha_by_repo_json = ?, candidate_manifest_hash = ?
           WHERE space_id = ? AND id = ? AND fencing_token = ? AND status = 'running'`,
        )
        .run(
          JSON.stringify(commitShaByRepo),
          manifestHash,
          snapshot.spaceId,
          snapshot.runId,
          snapshot.fencingToken,
        );

      const { lintSpec, testSpec } = detectRepoCheckSpecs(snapshot.worktreePath);

      const gate = await runCandidateDeterministicGate(this.studioDb, {
        spaceId: snapshot.spaceId,
        runId: snapshot.runId,
        executionBaselineRevisionId: params.baselineRevisionId,
        commitShaByRepo,
        executeArchLint: async (): Promise<CheckExecutionOutput> => {
          const out = await this.execArgvCheck(lintSpec, snapshot.worktreePath);
          const combined = `${out.stdout}\n${out.stderr}`.trim();
          return {
            passed: out.exitCode === 0,
            exitCode: out.exitCode,
            executedTestCount: 1,
            assertionDelta: 0,
            durationMs: out.durationMs,
            rawLog: combined || lintSpec.label,
            summary:
              out.exitCode === 0
                ? `Lint passed (${lintSpec.label})`
                : `Lint failed (${lintSpec.label}): ${combined.slice(0, 200)}`,
          };
        },
        executeIntegrationTests: async (): Promise<CheckExecutionOutput> => {
          const out = await this.execArgvCheck(testSpec, snapshot.worktreePath);
          const combined = `${out.stdout}\n${out.stderr}`.trim();
          return {
            passed: out.exitCode === 0,
            exitCode: out.exitCode,
            executedTestCount: estimateExecutedTests(combined),
            assertionDelta,
            durationMs: out.durationMs,
            rawLog: combined || testSpec.label,
            summary:
              out.exitCode === 0
                ? `Tests passed (${testSpec.label})`
                : `Tests failed (${testSpec.label}): ${combined.slice(0, 200)}`,
          };
        },
      });

      this.assertRunStillActiveAndAligned(
        snapshot.spaceId,
        snapshot.projectId,
        snapshot.runId,
        snapshot.fencingToken,
        params.baselineRevisionId,
      );

      // Do NOT start a preview server when deterministic gates fail; transition execution_run to failed cleanly.
      if (!gate.passed) {
        snapshot.passedArtifacts = gate.artifactIds.length > 1 ? 1 : 0;
        snapshot.failedArtifacts = 1;
        snapshot.stage = "failed";
        snapshot.status = "failed";
        snapshot.error = gate.reason;
        transitionExecutionRun(this.studioDb, {
          spaceId: snapshot.spaceId,
          runId: snapshot.runId,
          expectedFencingToken: snapshot.fencingToken,
          nextStatus: "failed",
          endedAt: new Date().toISOString(),
        });
        persist();
        return;
      }

      snapshot.stage = "preview";
      persist();

      const preview = await startWorktreePreviewServer({
        worktreePath: snapshot.worktreePath,
        commitSha: candidateSha,
        branchName: snapshot.branchName,
        changedFiles,
      });
      this.previews.set(snapshot.runId, preview);
      snapshot.previewUrl = preview.url;
      snapshot.previewPort = preview.port;

      const healthRes = await fetch(`${preview.url}/health`);
      if (!healthRes.ok) {
        throw new Error(`PREVIEW_HEALTH_PROBE_FAILED:${healthRes.status}`);
      }

      this.assertRunStillActiveAndAligned(
        snapshot.spaceId,
        snapshot.projectId,
        snapshot.runId,
        snapshot.fencingToken,
        params.baselineRevisionId,
      );

      upsertWorktreeInventory(this.studioDb, {
        id: snapshot.worktreeId,
        spaceId: snapshot.spaceId,
        projectId: snapshot.projectId,
        repoBindingId: params.repoBindingId,
        hostId: this.studioDb.hostId,
        branchName: snapshot.branchName,
        path: snapshot.worktreePath,
        diskBytes: 0,
        dirty: false,
        merged: false,
        activePreview: true,
      });

      registerMilestonePreview(this.studioDb, {
        spaceId: snapshot.spaceId,
        projectId: snapshot.projectId,
        milestoneId: snapshot.milestoneId,
        previewRefsByRepo: {
          [params.repoBindingId]: {
            url: preview.url,
            commitSha: candidateSha,
            port: preview.port,
            builtAt: new Date().toISOString(),
          },
        },
      });

      const brief = createMilestoneDecisionBrief(this.studioDb, {
        briefId: `brief_${randomUUID().slice(0, 10)}`,
        spaceId: snapshot.spaceId,
        projectId: snapshot.projectId,
        milestoneId: snapshot.milestoneId,
        authorityUserId: params.authorityUserId,
        targetOutcome: `Verify and deliver ${params.milestoneTitle}`,
        mechanismSummary: `Real Paseo coding agent (${snapshot.provider}) executed in isolated worktree ${snapshot.branchName}`,
        costAndTradeoffs: [
          `Changed ${changedFiles.length} file(s)`,
          `Deterministic checks ran in ${gate.totalDurationMs}ms`,
        ],
        affectedModules: changedFiles,
        verifiedFacts: [
          `Candidate commit ${candidateSha.slice(0, 12)} created on ${snapshot.branchName}`,
          `Isolated Runner gate: ${gate.reason}`,
          `Live Preview HTTP 200 verified at ${preview.url}`,
        ],
      });

      snapshot.briefId = brief.briefId;
      snapshot.passedArtifacts = brief.payload.observedBehavior.hostVerifiedMetrics.passedCount;
      snapshot.failedArtifacts = brief.payload.observedBehavior.hostVerifiedMetrics.failedCount;
      snapshot.stage = "awaiting_decision";
      snapshot.status = "completed";
      snapshot.error = null;
      persist();
    } catch (error) {
      await this.stopPreview(snapshot.runId);
      snapshot.previewUrl = null;
      snapshot.previewPort = null;
      snapshot.status = "failed";
      snapshot.stage = "failed";
      snapshot.error = error instanceof Error ? error.message : String(error);
      persist();
      if (!this.closed) {
        try {
          const cur = this.studioDb.db
            .prepare("SELECT status FROM execution_runs WHERE space_id = ? AND id = ?")
            .get(snapshot.spaceId, snapshot.runId) as { status: string } | undefined;
          if (cur?.status === "running") {
            transitionExecutionRun(this.studioDb, {
              spaceId: snapshot.spaceId,
              runId: snapshot.runId,
              expectedFencingToken: snapshot.fencingToken,
              nextStatus: "failed",
              endedAt: new Date().toISOString(),
            });
          }
        } catch {
          // Ignore secondary transition failure when space is paused or aborted.
        }
      }
    } finally {
      this.backgroundTasks.delete(snapshot.runId);
    }
  }

  private async withRepoMergeLock<T>(repoKey: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.repoMergeLocks.get(repoKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((res) => {
      release = res;
    });
    const chained = previous.then(() => current);
    this.repoMergeLocks.set(repoKey, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.repoMergeLocks.get(repoKey) === chained) {
        this.repoMergeLocks.delete(repoKey);
      }
    }
  }

  /**
   * Executes an authorized local merge delivery after human approval (`decided + ship`):
   * strictly requires a pre-existing valid `AuthorizationGrant` (never self-mints grants),
   * serializes primary-repo merges, checks clean working tree, aborts on merge conflict,
   * and separates merge completion from best-effort worktree cleanup.
   */
  public async shipApprovedLocalMerge(input: {
    spaceId: string;
    runId: string;
    principalId: string;
  }): Promise<{
    delivered: boolean;
    reason: string;
    mergedCommitSha: string | null;
    worktreeCleaned: boolean;
    cleanupWarning: string | null;
    agentArchived: boolean;
  }> {
    assertSpaceOperational(this.studioDb, input.spaceId);
    const snapshot = this.getRun(input.spaceId, input.runId);
    if (!snapshot) {
      return {
        delivered: false,
        reason: "RUN_NOT_FOUND",
        mergedCommitSha: null,
        worktreeCleaned: false,
        cleanupWarning: null,
        agentArchived: false,
      };
    }
    if (!snapshot.briefId || !snapshot.candidateManifestHash) {
      return {
        delivered: false,
        reason: "BRIEF_OR_MANIFEST_NOT_READY",
        mergedCommitSha: null,
        worktreeCleaned: false,
        cleanupWarning: null,
        agentArchived: false,
      };
    }

    const bindings = listProjectRepoBindings(this.studioDb, {
      spaceId: snapshot.spaceId,
      projectId: snapshot.projectId,
    });
    const repo = bindings.find((b) => b.id === snapshot.repoBindingId);
    if (!repo) {
      return {
        delivered: false,
        reason: "REPO_BINDING_NOT_FOUND",
        mergedCommitSha: null,
        worktreeCleaned: false,
        cleanupWarning: null,
        agentArchived: false,
      };
    }

    const safeDefaultBranch = assertSafeGitBranchName(repo.defaultBranch);
    const safeFeatureBranch = assertSafeGitBranchName(snapshot.branchName);

    return this.withRepoMergeLock(repo.localPath, async () => {
      let mergedCommitSha: string | null = null;
      let worktreeCleaned = false;
      let cleanupWarning: string | null = null;
      let mergeFailureReason: string | null = null;

      const delivery = await executeAuthorizedDelivery(this.studioDb, {
        spaceId: snapshot.spaceId,
        projectId: snapshot.projectId,
        milestoneId: snapshot.milestoneId,
        briefId: snapshot.briefId!,
        runId: snapshot.runId,
        expectedFencingToken: snapshot.fencingToken,
        expectedCandidateManifestHash: snapshot.candidateManifestHash!,
        principalId: input.principalId,
        repoTargets: [{ repoBindingId: repo.id, adapter: repo.deliveryAdapter }],
        executeAdapter: async () => {
          const dirtyCheck = await this.execGit(["status", "--porcelain"], repo.localPath);
          if (dirtyCheck.stdout.trim().length > 0) {
            mergeFailureReason = "PRIMARY_REPO_DIRTY";
            return "failed";
          }

          await this.stopPreview(snapshot.runId);
          try {
            await this.execGit(["checkout", safeDefaultBranch], repo.localPath);
            await this.execGit(
              [
                "-c",
                "user.name=Paseo Studio",
                "-c",
                "user.email=studio@local.invalid",
                "merge",
                "--no-ff",
                safeFeatureBranch,
                "-m",
                `feat(studio): deliver ${snapshot.milestoneId}`,
              ],
              repo.localPath,
            );
            const mergedHead = await this.execGit(["rev-parse", "HEAD"], repo.localPath);
            mergedCommitSha = mergedHead.stdout.trim();
          } catch (error) {
            mergeFailureReason = error instanceof Error ? error.message : "GIT_MERGE_FAILED";
            try {
              await this.execGit(["merge", "--abort"], repo.localPath);
            } catch {
              // Ignore if not in merge state.
            }
            return "failed";
          }

          // Merge succeeded — record merged state first, then perform cleanup separately without failing delivery.
          try {
            upsertWorktreeInventory(this.studioDb, {
              id: snapshot.worktreeId,
              spaceId: snapshot.spaceId,
              projectId: snapshot.projectId,
              repoBindingId: repo.id,
              hostId: this.studioDb.hostId,
              branchName: safeFeatureBranch,
              path: snapshot.worktreePath,
              diskBytes: 0,
              dirty: false,
              merged: true,
              activePreview: false,
            });

            const cleanup = evaluateWorktreeCleanup(this.studioDb, {
              spaceId: snapshot.spaceId,
              worktreeId: snapshot.worktreeId,
            });
            if (cleanup.eligible) {
              await this.execGit(["worktree", "remove", snapshot.worktreePath], repo.localPath);
              await this.execGit(["branch", "-d", safeFeatureBranch], repo.localPath);
              this.studioDb.db
                .prepare(
                  "UPDATE workspace_worktrees SET status = 'cleaned', updated_at = ? WHERE space_id = ? AND id = ?",
                )
                .run(new Date().toISOString(), snapshot.spaceId, snapshot.worktreeId);
              worktreeCleaned = true;
            } else {
              cleanupWarning = cleanup.reason;
            }
          } catch (error) {
            cleanupWarning = error instanceof Error ? error.message : "WORKTREE_CLEANUP_FAILED";
          }
          return "ok";
        },
      });

      let agentArchived = false;
      if (delivery.delivered) {
        snapshot.stage = "delivered";
        snapshot.previewUrl = null;
        snapshot.previewPort = null;
        snapshot.error = null;
        snapshot.updatedAt = new Date().toISOString();
        this.persistRun(snapshot);

        const session = this.sessions.get(snapshot.runId);
        if (session) {
          this.sessions.delete(snapshot.runId);
          try {
            await session.archive();
            agentArchived = true;
          } catch {
            agentArchived = false;
          }
        }
      }

      return {
        delivered: delivery.delivered,
        reason: mergeFailureReason ? `${delivery.reason}:${mergeFailureReason}` : delivery.reason,
        mergedCommitSha,
        worktreeCleaned,
        cleanupWarning,
        agentArchived,
      };
    });
  }

  public async stopPreview(runId: string): Promise<void> {
    const active = this.previews.get(runId);
    if (!active) return;
    this.previews.delete(runId);
    await new Promise<void>((resolveClose) => {
      active.server.close(() => resolveClose());
    });
  }

  public async close(): Promise<void> {
    this.closed = true;
    const closeAll = Array.from(this.previews.values()).map(
      (p) =>
        new Promise<void>((resolveClose) => {
          p.server.close(() => resolveClose());
        }),
    );
    this.previews.clear();
    this.sessions.clear();
    this.backgroundTasks.clear();
    await Promise.all(closeAll);
  }

  public cleanupWorktreePathIfExists(worktreePath: string): void {
    if (existsSync(worktreePath)) {
      rmSync(worktreePath, { recursive: true, force: true });
    }
  }
}
