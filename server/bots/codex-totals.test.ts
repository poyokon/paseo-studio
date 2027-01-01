import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { codexTotals, latestTotals } from "./codex-totals";

const id = "01234567-abcd-7356-bbb1-66778899ffff";
const usage = (n: number) => ({ input_tokens: n, cached_input_tokens: 0, output_tokens: n * 2 });
const record = (n: number, thread = id) =>
  JSON.stringify({
    type: "token_usage_record",
    payload: { thread_id: thread, thread_token_usage: usage(n) },
  });
const event = (n: number) =>
  JSON.stringify({
    type: "event_msg",
    payload: { type: "token_count", info: { total_token_usage: usage(n), last_token_usage: usage(4) } },
  });
it("uses one cumulative checkpoint for paired records, retries and interrupted appends", () => {
  const rows = [
    record(4),
    event(4),
    record(8),
    event(8),
    event(8),
    record(90, "other"),
    event(-1),
    '{"type":"token_usage_record"',
  ].join("\n");
  expect(latestTotals(rows, id)).toEqual({ inputTokens: 8, cachedInputTokens: 0, outputTokens: 16 });
  expect(latestTotals(record(8), id)?.inputTokens).toBe(8);
  expect(
    latestTotals(
      '{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":9}}}}',
      id,
    ),
  ).toBeUndefined();
});
it("binds usage to the exact provider session and working directory, including after archive", async () => {
  const root = mkdtempSync(join(tmpdir(), "studio-meter-"));
  try {
    const dir = join(root, "archived_sessions");
    mkdirSync(dir);
    const meta = JSON.stringify({ type: "session_meta", payload: { id, cwd: root } });
    writeFileSync(
      join(dir, "rollout-test-" + id + ".jsonl"),
      [meta, "x".repeat(1200000), record(6), event(9)].join("\n"),
    );
    const source = {
      provider: "codex",
      persistence: { provider: "codex", sessionId: id },
      cwd: root,
      createdAt: new Date().toISOString(),
    } as const;
    expect((await codexTotals(source, root))?.inputTokens).toBe(9);
    expect(await codexTotals({ ...source, cwd: dir }, root)).toBeUndefined();
    expect(
      await codexTotals({ ...source, persistence: { ...source.persistence, sessionId: "../other" } }, root),
    ).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
