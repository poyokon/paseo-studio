import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { getBotIdentity, isBotAllowedForProject } from "../bots/identity";
import type { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";
import { listProjectRepoBindings } from "./service";

const run = promisify(execFile);
type Scope = { spaceId: string; projectId: string; threadId: string; bindingId: string };
type Request = Scope & { files: string[]; includeCi: boolean };
const defaults = /^(?:README\.md|pyproject\.toml|(?:web\/)?package\.json|\.github\/workflows\/ci\.ya?ml)$/i;
const sensitive =
  /(?:secret|password|passwd|private[_ -]?key|credential|api[_ -]?key|token)\s*["']?\s*[:=]|BEGIN [\w ]*PRIVATE KEY|:\/\/[^/\s]+@|(?:gh[pousr]_|github_pat_|sk-)[\w-]{16,}|\uFFFD/i;

function allowed(path: string) {
  if (path.length > 160 || /secret|credential|password|token|private[-_]?key|(^|\/)\.\.?(\/|$)/i.test(path))
    return false;
  return (
    /^\.github\/workflows\/[\w-]+\.ya?ml$/.test(path) ||
    /^(?:[\w-]+\/)*[\w-][\w.-]*\.(?:md|toml|js|mjs|jsx|tsx?|py|go|rs|java|vue|svelte)$/.test(path) ||
    /^(?:[\w-]+\/)*(?:package\.json|requirements\.txt|Makefile)$/.test(path)
  );
}

async function git(cwd: string, ...args: string[]) {
  try {
    const { stdout } = await run("git", ["--no-replace-objects", ...args], {
      cwd,
      timeout: 5000,
      maxBuffer: 4_000_000,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        GIT_NO_LAZY_FETCH: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    return stdout;
  } catch {
    throw new Error("CONTEXT_GIT_UNAVAILABLE");
  }
}

const workflow = z.object({
  id: z.number().int().positive(),
  workflow_id: z.number(),
  head_sha: z.string(),
  name: z.string(),
  conclusion: z.string().nullable(),
  status: z.string(),
});
const step = z.object({ name: z.string(), conclusion: z.string().nullable() });
const clean = (s: string) => (sensitive.test(s) ? "[omitted]" : s.replace(/[\r\n\t]/g, " ").slice(0, 100));

async function github(path: string): Promise<unknown> {
  const { stdout } = await run("gh", ["api", "--hostname", "github.com", path], {
    timeout: 8000,
    maxBuffer: 2_000_000,
    encoding: "utf8",
  });
  return JSON.parse(stdout);
}

// Show GitHub's job and step results only. Never copy raw build logs into chat.
export async function ciSummary(origin: string, sha: string, fetch = github) {
  const slug = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w-]+\/[\w-][\w.-]*?)(?:\.git)?$/.exec(
    origin,
  )?.[1];
  if (!slug) throw new Error("CONTEXT_CI_ORIGIN");
  const base = `repos/${slug}/actions/runs`;
  const { workflow_runs } = z
    .object({ workflow_runs: z.array(workflow) })
    .parse(await fetch(`${base}?head_sha=${sha}&event=push&per_page=30`));
  const seen = new Set<number>();
  const lines: string[] = [];
  for (const r of workflow_runs.sort((a, b) => b.id - a.id)) {
    if (r.head_sha !== sha || seen.has(r.workflow_id) || seen.size >= 4) continue;
    seen.add(r.workflow_id);
    lines.push(
      `${clean(r.name)}: ${clean(r.conclusion ?? r.status)} https://github.com/${slug}/actions/runs/${r.id}`,
    );
    if (r.conclusion !== "failure") continue;
    const { jobs } = z
      .object({ jobs: z.array(step.extend({ steps: z.array(step).optional() })) })
      .parse(await fetch(`${base}/${r.id}/jobs?per_page=100`));
    for (const j of jobs.filter((job) => job.conclusion === "failure").slice(0, 6)) {
      const failed = j.steps?.filter((s) => s.conclusion === "failure").slice(0, 3);
      lines.push(
        `  FAILED ${clean(j.name)}: ${failed?.map((s) => clean(s.name)).join(", ") || "step unknown"}`,
      );
    }
  }
  return lines.length ? lines.join("\n") : "No matching push runs. CI unverified.";
}

function resolveScope(db: StudioDatabase, scope: Scope) {
  assertSpaceOperational(db, scope.spaceId);
  const thread = db.db
    .prepare(
      "SELECT bot_id FROM bot_threads WHERE space_id = ? AND project_id = ? AND id = ? AND status = 'active'",
    )
    .get(scope.spaceId, scope.projectId, scope.threadId) as { bot_id: string } | undefined;
  const bot = thread && getBotIdentity(db, scope.spaceId, thread.bot_id);
  const repo = listProjectRepoBindings(db, scope).find((b) => b.id === scope.bindingId);
  if (!bot || !repo || !isBotAllowedForProject(bot, scope.projectId)) throw new Error("CONTEXT_SCOPE_DENIED");
  return { botId: bot.id, path: repo.localPath, branch: repo.defaultBranch };
}

export class PlanningContext {
  private readonly previews = new Map<
    string,
    { scope: Scope; binding: string; text: string; expires: number }
  >();

  async preview(db: StudioDatabase, request: Request) {
    const { spaceId, projectId, threadId, bindingId, files, includeCi } = request;
    const scope = { spaceId, projectId, threadId, bindingId };
    const binding = resolveScope(db, scope);
    const cwd = binding.path;
    if (
      (await realpath(cwd).catch(() => null)) !== cwd ||
      (await git(cwd, "rev-parse", "--show-toplevel")).trim() !== cwd
    )
      throw new Error("CONTEXT_GIT_UNAVAILABLE");
    const sha = (
      await git(cwd, "rev-parse", "--verify", "--end-of-options", `refs/heads/${binding.branch}^{commit}`)
    ).trim();
    if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error("CONTEXT_GIT_UNAVAILABLE");
    const tree = await git(cwd, "ls-tree", "-rlz", sha);
    const blobs = new Map<string, { oid: string; size: number }>();
    for (const line of tree.split("\0")) {
      const match = /^100(?:644|755) blob ([a-f0-9]+) +(\d+)\t(.+)$/.exec(line);
      if (match && allowed(match[3]!)) blobs.set(match[3]!, { oid: match[1]!, size: Number(match[2]) });
    }
    const paths = [...blobs.keys()].sort((a, b) => Number(defaults.test(b)) - Number(defaults.test(a)));
    const listing = paths.slice(0, 120).join("\n").slice(0, 5000);
    const lines = [`Local commit ${sha} · filtered tree (up to 120 of ${paths.length} paths)`, listing];
    for (const path of files.length ? files : paths.filter((p) => defaults.test(p))) {
      const blob = blobs.get(path);
      if (!blob) throw new Error("CONTEXT_FILE_UNAVAILABLE");
      const body = blob.size <= 128_000 ? await git(cwd, "cat-file", "blob", blob.oid) : null;
      lines.push(
        `--- ${path} ---`,
        body === null || body.includes("\0") || sensitive.test(body)
          ? "[omitted: restricted or large]"
          : body.length > 4000
            ? body.slice(0, 4000) + "\n[truncated]"
            : body,
      );
    }
    if (includeCi) {
      try {
        const origin = await git(cwd, "config", "--local", "--get", "remote.origin.url");
        lines.push(
          "GitHub Actions · latest push per workflow (up to 4)",
          await ciSummary(origin.trim(), sha),
        );
      } catch {
        throw new Error("CONTEXT_CI_UNAVAILABLE");
      }
    }
    if (JSON.stringify(resolveScope(db, scope)) !== JSON.stringify(binding))
      throw new Error("CONTEXT_SCOPE_DENIED");
    const text = lines.join("\n");
    const id = randomUUID();
    for (const [key, value] of this.previews) {
      if (value.expires <= Date.now() || this.previews.size >= 32) this.previews.delete(key);
    }
    this.previews.set(id, { scope, binding: JSON.stringify(binding), text, expires: Date.now() + 600000 });
    return { id, text };
  }

  consume(db: StudioDatabase, id: string, spaceId: string, projectId: string | null, threadId: string) {
    const entry = this.previews.get(id);
    if (
      !entry ||
      entry.expires <= Date.now() ||
      entry.scope.spaceId !== spaceId ||
      entry.scope.projectId !== projectId ||
      entry.scope.threadId !== threadId ||
      entry.binding !== JSON.stringify(resolveScope(db, entry.scope))
    )
      throw new Error("CONTEXT_EXPIRED");
    this.previews.delete(id);
    return entry.text;
  }
}
