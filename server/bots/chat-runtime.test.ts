import { readThreadTasks } from "./thread-tasks";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { describe, expect, it } from "vitest";
import { StudioDatabase } from "../db/client";
import { migrateUp, migrateDown } from "../db/migrations";
import { listDraftProposals, readPendingProposal, reviewDraftProposal } from "../projects/docs-sync";
import {
  createDraftDocumentVersion,
  createProject,
  freezeProjectRevision,
  listLatestProjectDocuments,
} from "../projects/service";
import { createSpace, setSpacePaused } from "../spaces/service";
import { parseBotReplyDirectives, StudioBotChatRuntime } from "./chat-runtime";
import { createBotIdentity } from "./identity";
import { writeBotMemory } from "./memory";
import { listSpaceDelegations } from "./threads";

describe("StudioBotChatRuntime & Plan & Design Co-Creation Room", () => {
  it("runs Space-isolated Bot chat with memory scoping, co-creation doc proposals, handoff, and double-send protection", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "paseo-studio-botchat-"));
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-chat" });
    const observedPrompts: string[] = [];

    let releaseTurn!: () => void;
    const turnBarrier = new Promise<void>((r) => {
      releaseTurn = r;
    });
    let callCount = 0;

    const runtime = new StudioBotChatRuntime({
      studioDb,
      sessionsBaseDir: tempDir,
      deps: {
        spawnChatAgent: async ({ prompt }) => {
          observedPrompts.push(prompt);
          const idx = ++callCount;
          return {
            agentId: `agent-chat-${idx}`,
            waitForFinish: async () => {
              if (idx === 1) await turnBarrier;
              return {
                status: "idle",
                lastMessage: [
                  "Here is the updated architecture proposal.",
                  "```reply",
                  '{"title":"Architecture Draft","status":"Proposed","sections":[{"title":"Core","items":["Strict space isolation"]}]}',
                  "```",
                  "```studio-doc:architecture",
                  "# Proposed Architecture v2\nAll writes scoped by space_id." + " detail".repeat(60) + " End.",
                  "```",
                ].join("\n"),
              };
            },
            archive: async () => {},
          };
        },
      },
    });

    try {
      createSpace(studioDb, { id: "space-a", slug: "space-a", name: "Space A", isolationMode: "logical", defaultProfile: "solo_autonomous" });
      createSpace(studioDb, { id: "space-b", slug: "space-b", name: "Space B", isolationMode: "logical", defaultProfile: "solo_autonomous" });

      const botA = createBotIdentity(studioDb, { id: "bot-a", spaceId: "space-a", name: "Chief A", roleTemplateId: "orchestrator" });
      const botB = createBotIdentity(studioDb, { id: "bot-b", spaceId: "space-b", name: "Chief B", roleTemplateId: "orchestrator" });

      writeBotMemory(studioDb, { id: "m-a", spaceId: "space-a", botId: botA.id, topic: "rule", content: "SPACE_A_FACT_ONLY" });
      writeBotMemory(studioDb, { id: "m-b", spaceId: "space-b", botId: botB.id, topic: "rule", content: "SPACE_B_PRIVATE_SECRET" });

      createProject(studioDb, { id: "proj-a", spaceId: "space-a", title: "Alpha Project" });
      createDraftDocumentVersion(studioDb, { id: "doc-architecture", spaceId: "space-a", projectId: "proj-a", kind: "architecture", content: "# Frozen v1" });
      freezeProjectRevision(studioDb, {
        revisionId: "rev-a-1",
        spaceId: "space-a",
        projectId: "proj-a",
        revisionKind: "initial",
        taskTree: [
          {
            id: "ms-1",
            seq: 1,
            title: "M1",
            dependsOnMilestoneIds: [],
            acceptanceCriteria: ["ok"],
            issues: [{ id: "iss-1", title: "I1", dependsOnIssueIds: [] }],
          },
        ],
        frozenBy: "operator",
      });

      const thread = runtime.createThread({
        spaceId: "space-a",
        botId: botA.id,
        projectId: "proj-a",
        title: "Plan & Design Room",
      });

      const sent = await runtime.sendMessage({} as PaseoApi, {
        spaceId: "space-a",
        threadId: thread.threadId,
        senderId: "operator",
        body: "Propose a v2 architecture update.",
      });
      expect(sent.turnStatus).toBe("running");

      // Concurrent double-send on same thread MUST be rejected!
      await expect(
        runtime.sendMessage({} as PaseoApi, {
          spaceId: "space-a",
          threadId: thread.threadId,
          senderId: "operator",
          body: "Second message while running",
        }),
      ).rejects.toThrow(/BOT_TURN_ALREADY_RUNNING/);

      releaseTurn();
      await runtime.waitForThreadIdle("space-a", thread.threadId);

      // Prompt received Space A memory and NEVER Space B memory!
      expect(observedPrompts[0]).toContain("SPACE_A_FACT_ONLY");
      expect(observedPrompts[0]).not.toContain("SPACE_B_PRIVATE_SECRET");

      const state = runtime.readThreadState({ spaceId: "space-a", threadId: thread.threadId });
      expect(state.thread?.turnStatus).toBe("idle");
      expect(state.messages).toHaveLength(2);
      expect(state.messages[1]?.senderKind).toBe("bot");
      expect(state.messages[1]?.cardJson).toContain("Architecture Draft");

      // Co-creation doc proposal was queued as pending WITHOUT mutating frozen v1!
      const docsBeforeAccept = listLatestProjectDocuments(studioDb, { spaceId: "space-a", projectId: "proj-a" });
      expect(docsBeforeAccept[0]?.version).toBe(1);
      expect(docsBeforeAccept[0]?.status).toBe("frozen");

      const proposals = listDraftProposals(studioDb, { spaceId: "space-a", projectId: "proj-a" });
      expect(proposals).toHaveLength(1);
      expect(proposals[0]?.status).toBe("pending");
      expect(proposals[0]?.source).toBe("bot");

      const scope = { spaceId: "space-a", projectId: "proj-a", proposalId: proposals[0]!.id };
      migrateDown(studioDb.db, 7);
      expect(listDraftProposals(studioDb, scope)[0]?.source).toBe("human");
      migrateUp(studioDb.db);
      expect(listDraftProposals(studioDb, scope)).toEqual(proposals);
      expect(readPendingProposal(studioDb, scope).content.slice(240)).toContain("End.");
      expect(() => readPendingProposal(studioDb, { ...scope, projectId: "other" })).toThrow("NOT_FOUND");
      expect(() => reviewDraftProposal(studioDb, {
        ...scope, decision: "accept", expectedContentHash: "stale",
      })).toThrow("CONTENT_CHANGED");

      // Human accepts proposal -> creates NEW draft v2 (never self-freezes!).
      const accepted = reviewDraftProposal(studioDb, {
        spaceId: "space-a",
        projectId: "proj-a",
        proposalId: proposals[0]!.id,
        expectedContentHash: proposals[0]!.proposedContentHash,
        decision: "accept",
      });
      expect(accepted).toEqual({
        reviewed: true,
        status: "accepted",
        createdDocId: "doc-architecture",
        createdDocVersion: 2,
      });
      const docsAfterAccept = listLatestProjectDocuments(studioDb, { spaceId: "space-a", projectId: "proj-a" });
      expect(docsAfterAccept[0]?.version).toBe(2);
      expect(docsAfterAccept[0]?.status).toBe("draft");

      // Handoff creates successor thread and marks old thread readonly (`handed_off`).
      const handed = runtime.handoffThread({
        spaceId: "space-a",
        projectId: "proj-a",
        botId: botA.id,
        newTitle: "Plan & Design (Phase 2)",
        readonlyContextSummary: "Agreed on v2 architecture draft.",
      });
      expect(handed.threadId).not.toBe(thread.threadId);
      await expect(
        runtime.sendMessage({} as PaseoApi, {
          spaceId: "space-a",
          threadId: thread.threadId,
          senderId: "operator",
          body: "Should fail on handed_off thread",
        }),
      ).rejects.toThrow(/THREAD_NOT_ACTIVE/);
    } finally {
      runtime.close();
      studioDb.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("executes intra-Space delegation and isolates paused-Space startup recovery", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "paseo-studio-botdel-"));
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-chat" });

    const runtime = new StudioBotChatRuntime({
      studioDb,
      sessionsBaseDir: tempDir,
      deps: {
        spawnChatAgent: async ({ title }) => ({
          agentId: `agent-${title.slice(0, 8)}`,
          waitForFinish: async () => {
            if (title.startsWith("CrossCheck")) {
              return {
                status: "idle",
                lastMessage: '```json\n{"costAndTradeoffs":["Low complexity"],"findings":[]}\n```',
              };
            }
            return { status: "idle", lastMessage: "Verified architecture boundary cleanly." };
          },
          archive: async () => {},
        }),
      },
    });

    try {
      // Directive parser smoke check
      const parsed = parseBotReplyDirectives('Hello\n```studio-doc:adr\n# ADR-1\n```');
      expect(parsed.docProposals).toEqual([{ docKind: "adr", content: "# ADR-1" }]);

      createSpace(studioDb, { id: "sp-1", slug: "sp-1", name: "Space 1", isolationMode: "logical", defaultProfile: "team_governed" });
      createSpace(studioDb, { id: "sp-2", slug: "sp-2", name: "Space 2", isolationMode: "logical", defaultProfile: "solo_autonomous" });

      const lead = createBotIdentity(studioDb, { id: "bot-lead", spaceId: "sp-1", name: "Lead", roleTemplateId: "orchestrator" });
      const arch = createBotIdentity(studioDb, { id: "bot-arch", spaceId: "sp-1", name: "Architect", roleTemplateId: "architect" });
      const otherBot = createBotIdentity(studioDb, { id: "bot-other", spaceId: "sp-2", name: "Other", roleTemplateId: "architect" });

      createProject(studioDb, { id: "proj-1", spaceId: "sp-1", title: "Team Project" });
      createDraftDocumentVersion(studioDb, { id: "doc-overview", spaceId: "sp-1", projectId: "proj-1", kind: "overview", content: "# Overview" });

      const thread = runtime.createThread({ spaceId: "sp-1", botId: lead.id, projectId: "proj-1", title: "Main" });

      // Cross-space delegation MUST fail!
      await expect(
        runtime.executeDelegation({} as PaseoApi, {
          spaceId: "sp-1",
          fromBotId: lead.id,
          toBotId: otherBot.id,
          title: "Illegal Cross-Space",
          instructions: "Should fail",
        }),
      ).rejects.toThrow(/CROSS_SPACE_OR_UNKNOWN_BOT_DELEGATION/);

      const sibling = runtime.createThread({ spaceId: "sp-1", botId: lead.id, projectId: "proj-1", title: "Other" });
      const origin = { spaceId: "sp-1", parentThreadId: thread.threadId, fromBotId: lead.id,
        projectId: "proj-1", toBotId: arch.id, title: "Task", instructions: "Review" };
      for (const override of [{ projectId: "other" }, { projectId: null }, { fromBotId: arch.id }]) {
        await expect(runtime.executeDelegation({} as PaseoApi, { ...origin, ...override }))
          .rejects.toThrow("TASK_THREAD_MISMATCH");
      }
      expect(listSpaceDelegations(studioDb, "sp-1")).toEqual([]);
      // Intra-space delegation completes and posts receipt to parent thread.
      const del = await runtime.executeDelegation({} as PaseoApi, {
        spaceId: "sp-1",
        fromBotId: lead.id,
        toBotId: arch.id,
        projectId: "proj-1",
        parentThreadId: thread.threadId,
        title: "Review Auth Boundary",
        instructions: "Check fail-closed grants.",
      });
      await runtime.waitForDelegation("sp-1", del.delegationId);

      const tasks = readThreadTasks(studioDb, "sp-1", thread.threadId);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({ id: del.delegationId, owner: "Architect", stage: "completed" });
      expect(tasks[0]!.steps.map(s => s.stage)).toEqual(["queued", "running", "completed"]);
      expect(readThreadTasks(studioDb, "sp-1", sibling.threadId)).toEqual([]);
      expect(readThreadTasks(studioDb, "sp-2", thread.threadId)).toEqual([]);
      const delegations = listSpaceDelegations(studioDb, "sp-1");
      expect(delegations[0]?.status).toBe("completed");
      expect(delegations[0]?.receiptSummary).toContain("Verified architecture boundary");
      const threadState = runtime.readThreadState({ spaceId: "sp-1", threadId: thread.threadId });
      expect(threadState.messages.some((m) => m.senderKind === "system" && m.body.includes("Delegation Receipt"))).toBe(true);

      // Startup recovery safely converges orphaned running turn even on a paused Space.
      studioDb.db
        .prepare("UPDATE bot_thread_sessions SET turn_status = 'running' WHERE space_id = ? AND thread_id = ?")
        .run("sp-1", thread.threadId);
      setSpacePaused(studioDb, { spaceId: "sp-1", paused: true });
      const rec = runtime.recoverOnStartup();
      expect(rec.failedSpaceIds).toEqual([]);
      expect(rec.recoveredThreadIds).toContain(thread.threadId);
      expect(runtime.readThreadState({ spaceId: "sp-1", threadId: thread.threadId }).thread?.turnStatus).toBe("failed");
    } finally {
      runtime.close();
      studioDb.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
