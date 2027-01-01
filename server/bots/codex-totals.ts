import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { PaseoAgent } from "@getpaseo/client";

export type Totals = { inputTokens: number; cachedInputTokens: number; outputTokens: number };
const valid = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// The two Codex records often describe the same call. Both carry an inclusive
// thread total. Use the newest complete checkpoint, never add paired reports.
export function latestTotals(lines: string, sessionId: string): Totals | undefined {
  const records = lines.split("\n");
  for (let i = records.length - 1; i >= 0; i--) {
    const line = records[i]!;
    if (!line.includes('"token_count"') && !line.includes('"token_usage_record"')) continue;
    try {
      const row = JSON.parse(line);
      const p = row.payload;
      const t =
        row.type === "token_usage_record" && (!p.thread_id || p.thread_id === sessionId)
          ? p.thread_token_usage
          : row.type === "event_msg" && p.type === "token_count"
            ? p.info?.total_token_usage
            : undefined;
      if (
        t &&
        valid(t.input_tokens) &&
        valid(t.cached_input_tokens) &&
        valid(t.output_tokens) &&
        t.cached_input_tokens <= t.input_tokens
      ) {
        return {
          inputTokens: t.input_tokens,
          cachedInputTokens: t.cached_input_tokens,
          outputTokens: t.output_tokens,
        };
      }
    } catch {
      /* A live append may end part-way through a record. */
    }
  }
  return undefined;
}

type Source = Pick<PaseoAgent, "provider" | "persistence" | "runtimeInfo" | "createdAt" | "cwd">;
// Studio creates a new provider session for each turn. Resolve only its own
// local file. Never accept a path or session id from project data or a client.
export async function codexTotals(
  agent: Source | null,
  home = process.env.CODEX_HOME || join(homedir(), ".codex"),
): Promise<Totals | undefined> {
  if (agent?.provider !== "codex") return;
  const id = agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId;
  if (!id || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) return;
  const created = Date.parse(agent.createdAt);
  if (!Number.isFinite(created)) return;
  const base = await realpath(home);
  const days = [0, 1, -1].map((offset) => {
    const day = new Date(created + offset * 86400000);
    return join(
      base,
      "sessions",
      String(day.getFullYear()),
      String(day.getMonth() + 1).padStart(2, "0"),
      String(day.getDate()).padStart(2, "0"),
    );
  });
  for (const dir of [...days, join(base, "archived_sessions")]) {
    if ((await realpath(dir).catch(() => null)) !== dir) continue;
    const matches = (await readdir(dir)).filter(
      (n) => n.startsWith("rollout-") && n.endsWith("-" + id + ".jsonl"),
    );
    if (!matches.length) continue;
    if (matches.length !== 1) return;
    const f = await open(
      join(dir, matches[0]!),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const st = await f.stat();
      if (!st.isFile() || !st.size) return;
      const head = Buffer.alloc(Math.min(st.size, 256 * 1024));
      const first = await f.read(head, 0, head.length, 0);
      const header = JSON.parse(head.subarray(0, first.bytesRead).toString().split("\n", 1)[0]!);
      if (
        header.type !== "session_meta" ||
        header.payload?.id !== id ||
        !agent.cwd ||
        typeof header.payload.cwd !== "string" ||
        resolve(header.payload.cwd) !== resolve(agent.cwd)
      )
        return;
      if (st.size === first.bytesRead) return latestTotals(head.toString(), id);
      const tail = Buffer.alloc(Math.min(st.size, 1024 * 1024));
      const end = await f.read(tail, 0, tail.length, st.size - tail.length);
      return latestTotals(tail.subarray(0, end.bytesRead).toString(), id);
    } finally {
      await f.close();
    }
  }
  return undefined;
}
