import type { PaseoAgentHandle } from "@getpaseo/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StudioDatabase } from "../db/client";
import { createSpace } from "../spaces/service";
import { createBotIdentity } from "./identity";
import { observeHandle, readWorkerLog, threadUsage, waitWithHistory } from "./session-history";
import { createBotThread, dispatchDelegation } from "./threads";

const spaceId = "sample",
  threadId = "main",
  taskId = "del_1";
const scope = { spaceId, threadId, key: taskId, worker: true, closed: () => false };
const logKey = { spaceId, threadId, taskId };
const result = { status: "idle", lastMessage: "Done" };
const session = { agentId: "agent", waitForFinish: async () => result };
const at = "2026-09-10T00:00:00Z";
const tool = { kind: "tool" as const, at, text: "read", status: "completed" };
let db: StudioDatabase;
beforeEach(() => {
  db = new StudioDatabase({ dbPath: ":memory:", hostId: "local" });
  for (const id of [spaceId, "other"])
    createSpace(db, { id, slug: id, name: id, isolationMode: "logical", defaultProfile: "solo_autonomous" });
  createBotIdentity(db, { spaceId, id: "lead", name: "Lead", roleTemplateId: "orchestrator" });
  createBotIdentity(db, { spaceId, id: "qa", name: "QA", roleTemplateId: "architect" });
  for (const id of [threadId, "sibling"]) createBotThread(db, { spaceId, id, botId: "lead", title: id });
  dispatchDelegation(db, {
    spaceId,
    id: taskId,
    parentThreadId: threadId,
    fromBotId: "lead",
    toBotId: "qa",
    title: "Verify",
    instructions: "Check notes",
    requestId: "req-1",
  });
});
afterEach(() => {
  vi.useRealTimers();
  db.close();
});

it("combines the latest report per turn with worker usage only within the parent thread", async () => {
  expect(threadUsage(db, spaceId, threadId)).toMatchObject({
    input: null,
    output: null,
    cached: null,
    sessions: 0,
  });
  for (const inputTokens of [10, 12, 12])
    await waitWithHistory(
      db,
      { ...session, cumulativeUsage: async () => ({ inputTokens, cachedInputTokens: 0, outputTokens: 3 }) },
      100,
      scope,
    );
  await waitWithHistory(
    db,
    { ...session, cumulativeUsage: async () => ({ inputTokens: 4, outputTokens: 1 }) },
    100,
    {
      ...scope,
      key: "turn",
      worker: false,
    },
  );
  expect(threadUsage(db, spaceId, threadId)).toEqual({
    sessions: 2,
    reported: 1,
    input: 16,
    cached: 0,
    output: 4,
  });
  expect(readWorkerLog(db, logKey)).toMatchObject({
    input: 12,
    cached: 0,
    output: 3,
    instructions: "Check notes",
  });
  expect(threadUsage(db, spaceId, "sibling").sessions).toBe(0);
  expect(() => readWorkerLog(db, { ...logKey, threadId: "sibling" })).toThrow("TASK_THREAD_MISMATCH");
  expect(() => readWorkerLog(db, { ...logKey, spaceId: "other" })).toThrow("TASK_THREAD_MISMATCH");
});
it("uses cumulative reports for main and worker even when last calls are identical", async () => {
  const turn = {
    ...session,
    lastUsage: () => ({ inputTokens: 2, cachedInputTokens: 1, outputTokens: 1 }),
    cumulativeUsage: async () => ({ inputTokens: 16, cachedInputTokens: 8, outputTokens: 5 }),
  };
  await waitWithHistory(db, turn, 100, scope);
  await waitWithHistory(db, turn, 100, scope);
  await waitWithHistory(db, turn, 100, { ...scope, key: "user", worker: false });
  expect(threadUsage(db, spaceId, threadId)).toEqual({
    sessions: 2,
    reported: 2,
    input: 32,
    cached: 16,
    output: 10,
  });
  expect(readWorkerLog(db, logKey)).toMatchObject({ cumulative: true, input: 16, cached: 8, output: 5 });
});
it("keeps live tool events and the final answer when the last fetch fails", async () => {
  vi.useFakeTimers();
  const readActivity = vi
    .fn()
    .mockResolvedValueOnce({ entries: [tool], truncated: true })
    .mockRejectedValue(new Error("offline"));
  const pending = waitWithHistory(
    db,
    {
      ...session,
      readActivity,
      waitForFinish: async () => {
        await new Promise((r) => setTimeout(r, 3500));
        return result;
      },
    },
    5000,
    scope,
  );
  await vi.advanceTimersByTimeAsync(3000);
  expect(readWorkerLog(db, logKey).entries).toEqual([tool]);
  await vi.advanceTimersByTimeAsync(500);
  expect(await pending).toEqual(result);
  expect(readWorkerLog(db, logKey)).toMatchObject({
    entries: [tool, { kind: "assistant", text: "Done" }],
    truncated: true,
    input: null,
  });
  expect(vi.getTimerCount()).toBe(0);
});
it("records only public assistant messages and tool names and status from the matching agent", async () => {
  const page = {
    agentId: "agent",
    hasOlder: true,
    agent: { lastUsage: { inputTokens: 10 } },
    entries: [
      { type: "reasoning", text: "private" },
      { type: "user_message", text: "prompt" },
      {
        type: "tool_call",
        name: "read",
        status: "completed",
        detail: { type: "read", input: "raw", output: "raw" },
      },
      { type: "assistant_message", text: "Done" },
    ].map((item) => ({ timestamp: at, item })),
  };
  const handle = observeHandle({
    id: "agent",
    current: () => null,
    timeline: { refetch: async () => page },
  } as unknown as PaseoAgentHandle);
  await waitWithHistory(db, { ...session, ...handle }, 100, scope);
  expect(readWorkerLog(db, logKey)).toEqual({
    entries: [tool, { kind: "assistant", text: "Done", at }],
    truncated: true,
    cumulative: false,
    input: 10,
    cached: null,
    output: null,
    instructions: "Check notes",
  });
  expect(threadUsage(db, spaceId, threadId)).toEqual({
    sessions: 1,
    reported: 0,
    input: null,
    cached: null,
    output: null,
  });
  page.agentId = "different";
  await expect(handle.readActivity()).rejects.toThrow("WORKER_TIMELINE_UNAVAILABLE");
});
