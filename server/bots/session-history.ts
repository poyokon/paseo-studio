import { codexTotals } from "./codex-totals";
import type { PaseoAgentHandle } from "@getpaseo/client";
import type { SessionUsage, WorkerLog } from "../../shared/studio";
import type { StudioDatabase } from "../db/client";

type Meter = { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number };
type Event = WorkerLog["entries"][number];
type Session = {
  agentId: string;
  lastUsage?: () => Meter | null;
  cumulativeUsage?: () => Promise<Meter | undefined>;
  readActivity?: () => Promise<{ entries: Event[]; truncated: boolean; usage?: Meter }>;
  waitForFinish: (
    timeout?: number,
  ) => Promise<{ status: string; lastMessage?: string | null; error?: string | null }>;
};
type Scope = { spaceId: string; threadId: string; key: string; worker: boolean; closed: () => boolean };

// Each Studio turn gets a fresh Paseo handle. Updates on that handle are
// snapshots, not increments. Never sum intermediate reports.
export function observeHandle(handle: PaseoAgentHandle) {
  return {
    lastUsage: () => handle.lastUsage,
    cumulativeUsage: () => codexTotals(handle.current()),
    readActivity: async () => {
      const page = await handle.timeline.refetch({
        direction: "tail",
        projection: "projected",
        limit: 200,
        timeoutMs: 1800,
      });
      if (page.agentId !== handle.id || page.error) throw Error("WORKER_TIMELINE_UNAVAILABLE");
      const entries: Event[] = [];
      const usage = page.agent?.lastUsage ?? undefined;
      for (const { item, timestamp } of page.entries) {
        if (item.type === "assistant_message" && item.text.trim()) {
          entries.push({ kind: "assistant", at: timestamp, text: item.text.trim() });
        } else if (item.type === "tool_call") {
          // No internal prompt, reasoning, command arguments, raw output or metadata.
          entries.push({
            kind: "tool",
            at: timestamp,
            text: /^[\w.:-]{1,96}$/.test(item.name) ? item.name : item.detail.type,
            status: item.status,
          });
        }
      }
      return { entries, usage, truncated: page.hasOlder };
    },
  };
}

function count(n?: number) {
  return n != null && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

// A missing or slow telemetry endpoint must never turn a successful task into a failure.
export async function waitWithHistory(
  db: StudioDatabase,
  session: Session,
  timeout: number | undefined,
  scope: Scope | undefined,
) {
  if (!scope) return session.waitForFinish(timeout);
  const { spaceId, threadId, key, worker, closed } = scope;
  let latest: Awaited<ReturnType<NonNullable<Session["readActivity"]>>> | undefined;
  let stopped = false;
  let inFlight = false;
  async function capture(final: boolean, answer?: string | null) {
    if (closed() || (!final && (inFlight || stopped))) return;
    inFlight = true;
    try {
      const page =
        worker && session.readActivity ? await session.readActivity().catch(() => undefined) : undefined;
      if (closed() || (!final && stopped)) return;
      const cumulative = await session.cumulativeUsage?.().catch(() => undefined);
      if (closed() || (!final && stopped)) return;
      const usage = cumulative ?? { ...session.lastUsage?.(), ...page?.usage };
      // Preserve the last successful timeline when only the final fetch fails.
      if (page) latest = page;
      const events = latest?.entries.slice() ?? [];
      if (worker && answer?.trim() && events.at(-1)?.text !== answer.trim()) {
        events.push({ kind: "assistant", text: answer.trim(), at: new Date().toISOString() });
      }
      let remaining = 48000;
      let truncated = latest?.truncated ?? false;
      const entries: Event[] = [];
      for (const entry of events.reverse()) {
        if (remaining <= 0) {
          truncated = true;
          break;
        }
        const text = entry.text.slice(0, remaining);
        if (text.length < entry.text.length) truncated = true;
        entries.push({ ...entry, text });
        remaining -= text.length;
      }
      db.assertSpaceWriteAuthority(spaceId);
      db.db
        .prepare(
          `INSERT INTO thread_sessions
        (space_id,thread_id,session_key,agent_id,input_tokens,cached_tokens,output_tokens,activity_json,is_cumulative)
        VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(space_id,thread_id,session_key) DO UPDATE SET
        input_tokens=excluded.input_tokens,
        cached_tokens=excluded.cached_tokens,
        output_tokens=excluded.output_tokens,
        is_cumulative=excluded.is_cumulative,
        activity_json=COALESCE(excluded.activity_json,activity_json)`,
        )
        .run(
          spaceId,
          threadId,
          key,
          session.agentId,
          count(usage.inputTokens),
          count(usage.cachedInputTokens),
          count(usage.outputTokens),
          worker && (page || entries.length)
            ? JSON.stringify({ entries: entries.reverse(), truncated })
            : null,
          cumulative ? 1 : 0,
        );
    } catch {
      /* Telemetry is optional, including during host shutdown. */
    } finally {
      inFlight = false;
    }
  }
  const timer = setInterval(() => {
    if (closed()) clearInterval(timer);
    else void capture(false);
  }, 3000);
  let result: Awaited<ReturnType<Session["waitForFinish"]>> | undefined;
  try {
    result = await session.waitForFinish(timeout);
    return result;
  } finally {
    stopped = true;
    clearInterval(timer);
    await capture(true, result?.lastMessage);
  }
}

export function threadUsage(db: StudioDatabase, spaceId: string, threadId: string): SessionUsage {
  db.assertSpaceWriteAuthority(spaceId);
  return db.db
    .prepare(
      `SELECT SUM(input_tokens) FILTER (WHERE is_cumulative=1) AS input,
 SUM(cached_tokens) FILTER (WHERE is_cumulative=1) AS cached,
 SUM(output_tokens) FILTER (WHERE is_cumulative=1) AS output,
 COUNT(*) AS sessions, COUNT(CASE WHEN is_cumulative=1 AND input_tokens IS NOT NULL AND cached_tokens IS NOT NULL AND output_tokens IS NOT NULL THEN 1 END) AS reported
 FROM thread_sessions WHERE space_id=? AND thread_id=?`,
    )
    .get(spaceId, threadId) as unknown as SessionUsage;
}

export function readWorkerLog(
  db: StudioDatabase,
  { spaceId, threadId, taskId }: { spaceId: string; threadId: string; taskId: string },
): WorkerLog {
  db.assertSpaceWriteAuthority(spaceId);
  const row = db.db
    .prepare(
      `SELECT s.activity_json, s.is_cumulative, s.input_tokens AS input, s.cached_tokens AS cached,
 s.output_tokens AS output, d.instructions
 FROM thread_tasks t
 LEFT JOIN thread_sessions s ON s.space_id=t.space_id AND s.thread_id=t.thread_id AND s.session_key=?
 LEFT JOIN bot_delegations d ON d.space_id=t.space_id AND d.id=t.delegation_id
 WHERE t.space_id=? AND t.thread_id=? AND (t.delegation_id=? OR t.run_id=?)`,
    )
    .get(taskId, spaceId, threadId, taskId, taskId) as
    | {
        activity_json: string | null;
        is_cumulative: number | null;
        input: number | null;
        cached: number | null;
        output: number | null;
        instructions: string | null;
      }
    | undefined;
  if (!row) throw Error("TASK_THREAD_MISMATCH");
  const log = row.activity_json ? JSON.parse(row.activity_json) : { entries: [], truncated: false };
  return {
    ...log,
    cumulative: row.is_cumulative === 1,
    input: row.input,
    cached: row.cached,
    output: row.output,
    instructions: row.instructions,
  };
}
