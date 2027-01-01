import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { describe, expect, it } from "vitest";
import { StudioDatabase } from "../db/client";
import { listProjectCrossChecks } from "../projects/cross-check";
import { createDraftDocumentVersion, createProject } from "../projects/service";
import { createSpace } from "../spaces/service";
import { type BotChatSessionHandle, StudioBotChatRuntime } from "./chat-runtime";
import { createBotIdentity } from "./identity";
import { listSpaceDelegations } from "./threads";

type WaitResult = { status: string; lastMessage?: string | null; error?: string | null };

function makeSession(result: WaitResult | (() => Promise<WaitResult>)): BotChatSessionHandle {
  return {
    agentId: `agent-${Math.random().toString(36).slice(2, 8)}`,
    waitForFinish: async () => (typeof result === "function" ? result() : result),
    archive: async () => {},
  };
}

function setupSpace(studioDb: StudioDatabase) {
  createSpace(studioDb, {
    id: "sp-fc",
    slug: "sp-fc",
    name: "Fail Closed Space",
    isolationMode: "logical",
    defaultProfile: "solo_autonomous",
  });
  const lead = createBotIdentity(studioDb, { id: "bot-lead", spaceId: "sp-fc", name: "Lead", roleTemplateId: "orchestrator" });
  const arch = createBotIdentity(studioDb, { id: "bot-arch", spaceId: "sp-fc", name: "Arch", roleTemplateId: "architect" });
  createProject(studioDb, { id: "proj-fc", spaceId: "sp-fc", title: "FC Project" });
  return { lead, arch };
}

describe("PR #2 review regressions: fail-closed turns, stuck-running recovery, and nested transactions", () => {
  it("treats timeout / permission / empty replies as failed turns and never writes a fake Bot message", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "paseo-studio-fc-"));
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-fc" });
    const outcomes: WaitResult[] = [
      { status: "timeout", lastMessage: null, error: null },
      { status: "permission", lastMessage: null, error: null },
      { status: "idle", lastMessage: "   ", error: null },
    ];
    let idx = 0;
    const runtime = new StudioBotChatRuntime({
      studioDb,
      sessionsBaseDir: tempDir,
      deps: { spawnChatAgent: async () => makeSession(outcomes[idx++]!) },
    });
    try {
      const { lead } = setupSpace(studioDb);
      const thread = runtime.createThread({ spaceId: "sp-fc", botId: lead.id, title: "T" });

      const expectedErrors = ["BOT_TURN_FAILED:timeout", "BOT_TURN_FAILED:permission", "BOT_EMPTY_RESPONSE"];
      for (const expected of expectedErrors) {
        await runtime.sendMessage({} as PaseoApi, {
          spaceId: "sp-fc",
          threadId: thread.threadId,
          senderId: "operator",
          body: "hello",
        });
        await runtime.waitForThreadIdle("sp-fc", thread.threadId);
        const state = runtime.readThreadState({ spaceId: "sp-fc", threadId: thread.threadId });
        expect(state.thread?.turnStatus).toBe("failed");
        expect(state.thread?.lastError).toBe(expected);
        expect(state.messages.every((m) => m.senderKind !== "bot")).toBe(true);
      }
    } finally {
      runtime.close();
      studioDb.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("releases the running slot when spawning fails and lets the next message proceed", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "paseo-studio-fc-"));
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-fc" });
    let attempt = 0;
    const runtime = new StudioBotChatRuntime({
      studioDb,
      sessionsBaseDir: tempDir,
      deps: {
        spawnChatAgent: async () => {
          attempt += 1;
          if (attempt === 1) throw new Error("SPAWN_FAILED");
          return makeSession({ status: "idle", lastMessage: "ok", error: null });
        },
      },
    });
    try {
      const { lead } = setupSpace(studioDb);
      const thread = runtime.createThread({ spaceId: "sp-fc", botId: lead.id, title: "T" });

      await expect(
        runtime.sendMessage({} as PaseoApi, { spaceId: "sp-fc", threadId: thread.threadId, senderId: "op", body: "a" }),
      ).rejects.toThrow("SPAWN_FAILED");
      expect(runtime.readThreadState({ spaceId: "sp-fc", threadId: thread.threadId }).thread?.turnStatus).toBe("failed");

      await runtime.sendMessage({} as PaseoApi, { spaceId: "sp-fc", threadId: thread.threadId, senderId: "op", body: "b" });
      await runtime.waitForThreadIdle("sp-fc", thread.threadId);
      expect(runtime.readThreadState({ spaceId: "sp-fc", threadId: thread.threadId }).thread?.turnStatus).toBe("idle");
    } finally {
      runtime.close();
      studioDb.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("fails delegations closed on spawn errors, rejects foreign parent threads, and recovers orphaned running delegations", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "paseo-studio-fc-"));
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-fc" });
    const runtime = new StudioBotChatRuntime({
      studioDb,
      sessionsBaseDir: tempDir,
      deps: {
        spawnChatAgent: async () => {
          throw new Error("DELEGATE_SPAWN_FAILED");
        },
      },
    });
    try {
      const { lead, arch } = setupSpace(studioDb);

      await expect(
        runtime.executeDelegation({} as PaseoApi, {
          spaceId: "sp-fc",
          fromBotId: lead.id,
          toBotId: arch.id,
          parentThreadId: "th-does-not-exist",
          title: "X",
          instructions: "Y",
        }),
      ).rejects.toThrow(/PARENT_THREAD_NOT_IN_SPACE/);
      expect(listSpaceDelegations(studioDb, "sp-fc")).toHaveLength(0);

      await expect(
        runtime.executeDelegation({} as PaseoApi, {
          spaceId: "sp-fc",
          fromBotId: lead.id,
          toBotId: arch.id,
          title: "X",
          instructions: "Y",
        }),
      ).rejects.toThrow("DELEGATE_SPAWN_FAILED");
      expect(listSpaceDelegations(studioDb, "sp-fc")[0]?.status).toBe("failed");

      // Simulate an orphaned running delegation left behind by a crash.
      studioDb.db
        .prepare(
          `INSERT INTO bot_delegations (id, space_id, from_bot_id, to_bot_id, project_id, title, instructions,
             status, receipt_summary, request_id, created_at, updated_at)
           VALUES ('del-orphan', 'sp-fc', ?, ?, NULL, 'Orphan', 'I', 'running', NULL, 'req-orphan', ?, ?)`,
        )
        .run(lead.id, arch.id, "2027-01-01T00:00:00Z", "2027-01-01T00:00:00Z");
      const rec = runtime.recoverOnStartup();
      expect(rec.recoveredDelegationIds).toContain("del-orphan");
      const orphan = listSpaceDelegations(studioDb, "sp-fc").find((d) => d.id === "del-orphan");
      expect(orphan?.status).toBe("failed");
      expect(orphan?.receiptSummary).toBe("INTERRUPTED_BY_RESTART");
    } finally {
      runtime.close();
      studioDb.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("blocks handoff while a turn is running and rejects unparseable cross-check output without persisting a verdict", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "paseo-studio-fc-"));
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-fc" });
    let release!: () => void;
    const barrier = new Promise<void>((r) => {
      release = r;
    });
    const runtime = new StudioBotChatRuntime({
      studioDb,
      sessionsBaseDir: tempDir,
      deps: {
        spawnChatAgent: async ({ title }) => {
          if (title.startsWith("CrossCheck")) {
            return makeSession({ status: "idle", lastMessage: "Looks fine to me, ship it.", error: null });
          }
          return makeSession(async () => {
            await barrier;
            return { status: "idle", lastMessage: "done", error: null };
          });
        },
      },
    });
    try {
      const { lead } = setupSpace(studioDb);
      createDraftDocumentVersion(studioDb, { id: "doc-o", spaceId: "sp-fc", projectId: "proj-fc", kind: "overview", content: "# O" });
      const thread = runtime.createThread({ spaceId: "sp-fc", botId: lead.id, projectId: "proj-fc", title: "P" });

      await runtime.sendMessage({} as PaseoApi, { spaceId: "sp-fc", threadId: thread.threadId, senderId: "op", body: "go" });
      expect(() =>
        runtime.handoffThread({
          spaceId: "sp-fc",
          projectId: "proj-fc",
          botId: lead.id,
          newTitle: "P2",
          readonlyContextSummary: "s",
        }),
      ).toThrow(/HANDOFF_BLOCKED_BY_RUNNING_TURN/);
      release();
      await runtime.waitForThreadIdle("sp-fc", thread.threadId);

      await expect(
        runtime.runPreFreezeCrossCheck({} as PaseoApi, {
          spaceId: "sp-fc",
          projectId: "proj-fc",
          authorityUserId: "op",
          targetOutcome: "t",
          reviewerAProvider: "codex/gpt-6.3-astra",
          reviewerBProvider: "antigravity/gemini-4-neon",
        }),
      ).rejects.toThrow(/CROSS_CHECK_REVIEWER_OUTPUT_UNPARSEABLE/);
      expect(listProjectCrossChecks(studioDb, { spaceId: "sp-fc", projectId: "proj-fc" })).toHaveLength(0);
    } finally {
      runtime.close();
      studioDb.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("never leaks transaction depth when BEGIN IMMEDIATE fails, and rolls back nested savepoints cleanly", () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-fc" });
    const depthOf = () => (studioDb as unknown as { txDepth: number }).txDepth;
    try {
      studioDb.db.exec("CREATE TABLE t (v INTEGER)");

      // Force BEGIN IMMEDIATE to fail by opening a raw transaction first.
      studioDb.db.exec("BEGIN");
      expect(() => studioDb.transaction(() => 1)).toThrow();
      expect(depthOf()).toBe(0);
      studioDb.db.exec("ROLLBACK");

      // Nested savepoint failure rolls back only the inner write.
      studioDb.transaction(() => {
        studioDb.db.prepare("INSERT INTO t (v) VALUES (1)").run();
        expect(() =>
          studioDb.transaction(() => {
            studioDb.db.prepare("INSERT INTO t (v) VALUES (2)").run();
            throw new Error("INNER_FAIL");
          }),
        ).toThrow("INNER_FAIL");
      });
      const rows = studioDb.db.prepare("SELECT v FROM t ORDER BY v").all() as Array<{ v: number }>;
      expect(rows.map((r) => r.v)).toEqual([1]);
      expect(depthOf()).toBe(0);
    } finally {
      studioDb.close();
    }
  });
});
