import { describe, expect, it } from "vitest";
import { parseQuickChoicesCard, parseRichReplyCard } from "../../shared/cards";
import { createAuthorizationGrant } from "../auth/grants";
import { StudioDatabase } from "../db/client";
import { createSpace, listAuthorizedSpaces, setSpacePaused } from "../spaces/service";
import { createBotIdentity, listSpaceBots, setBotHidden } from "./identity";
import { searchBotMemories, writeBotMemory } from "./memory";
import {
  appendBotMessage,
  createBotThread,
  dispatchDelegation,
  getProjectHandoff,
  handoffProjectThread,
  listSpaceDelegations,
  updateDelegationStatus,
} from "./threads";

function setupFourIdenticalSpaces(studioDb: StudioDatabase) {
  const spaceIds = ["space-1", "space-2", "space-3", "space-4"] as const;

  for (const spaceId of spaceIds) {
    createSpace(studioDb, {
      id: spaceId,
      slug: spaceId,
      name: `Workspace ${spaceId}`,
      isolationMode: "logical",
      defaultProfile: "team_governed",
    });

    // Intentionally use identical display names ("Lead", "Reviewer") and identical project IDs ("core-app")
    // across all 4 Spaces to verify zero cross-space bleed.
    createBotIdentity(studioDb, {
      id: "bot-lead",
      spaceId,
      name: "Lead",
      roleTemplateId: "orchestrator",
      toolPolicy: {
        allowedTools: ["repo.write", "secret.use", "delegation.dispatch"],
        autoApproveTools: ["repo.write", "secret.use"],
        readOnly: false,
      },
    });
    createBotIdentity(studioDb, {
      id: "bot-reviewer",
      spaceId,
      name: "Reviewer",
      roleTemplateId: "architect",
      toolPolicy: {
        allowedTools: ["pr.review", "repo.read"],
        autoApproveTools: ["pr.review"],
        readOnly: false,
      },
    });

    createAuthorizationGrant(studioDb, {
      id: `grant-alice-${spaceId}`,
      spaceId,
      principalId: "user-alice",
      resourceRef: "core-app",
      actions: ["repo.write", "pr.review", "secret.use", "project.write"],
      authVersion: 1,
      expiresAt: "2027-02-01T00:00:00.000Z",
    });
    createAuthorizationGrant(studioDb, {
      id: `grant-bob-${spaceId}`,
      spaceId,
      principalId: "user-bob",
      resourceRef: "core-app",
      actions: ["pr.review"],
      authVersion: 1,
      expiresAt: "2027-02-01T00:00:00.000Z",
    });

    writeBotMemory(studioDb, {
      id: `mem-${spaceId}`,
      spaceId,
      botId: "bot-lead",
      topic: "core-app-marker",
      content: `MARKER_ONLY_IN_${spaceId}`,
    });

    createBotThread(studioDb, {
      id: `thread-init-${spaceId}`,
      spaceId,
      botId: "bot-lead",
      projectId: "core-app",
      title: `Main thread ${spaceId}`,
    });

    handoffProjectThread(studioDb, {
      id: `ho-${spaceId}`,
      spaceId,
      projectId: "core-app",
      botId: "bot-lead",
      newThreadId: `thread-init-${spaceId}`,
      readonlyContextSummary: `Summary strictly for ${spaceId}`,
      authVersionBound: 1,
    });

  }

  return { spaceIds };
}

describe("M1-5: 4-Space 12-direction zero-crossing isolation and fault isolation", () => {
  it("enforces zero cross-space leakage across all 12 directed pairs of 4 identical-name Spaces", () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      const { spaceIds } = setupFourIdenticalSpaces(studioDb);

      let checkedDirections = 0;
      for (const src of spaceIds) {
        for (const dst of spaceIds) {
          if (src === dst) continue;
          checkedDirections += 1;

          // 1. Memory isolation: searching dst's unique marker from src yields 0 results.
          const leakedMemories = searchBotMemories(studioDb, {
            spaceId: src,
            botId: "bot-lead",
            query: `MARKER_ONLY_IN_${dst}`,
          });
          expect(leakedMemories).toHaveLength(0);

          // 2. Handoff isolation: src's handoff never exposes dst's summary.
          const handoff = getProjectHandoff(studioDb, {
            spaceId: src,
            projectId: "core-app",
            botId: "bot-lead",
          });
          expect(handoff?.readonlyContextSummary).toBe(`Summary strictly for ${src}`);

          // 3. Thread message isolation: src cannot append into dst's thread ID.
          expect(() =>
            appendBotMessage(studioDb, {
              id: `cross-msg-${src}-${dst}`,
              spaceId: src,
              threadId: `thread-init-${dst}`,
              senderKind: "human",
              senderId: "user-alice",
              body: "cross attempt",
            }),
          ).toThrow(/THREAD_NOT_IN_SPACE/);

        }
      }
      expect(checkedDirections).toBe(12);

      // Control Tower authorized listing never exposes unauthorized spaces.
      const onlySpace2 = listAuthorizedSpaces(studioDb, { allowedSpaceIds: ["space-2"] });
      expect(onlySpace2.map((s) => s.id)).toEqual(["space-2"]);
      expect(listAuthorizedSpaces(studioDb, { allowedSpaceIds: [] })).toEqual([]);
    } finally {
      studioDb.close();
    }
  });

  it("isolates single-Space faults/pauses and supports delegation, project-level handoffs, cards, and hidden bots", () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      setupFourIdenticalSpaces(studioDb);

      // Pause & fault space-1 -> space-1 operations fail, while space-2/3/4 keep progressing normally.
      setSpacePaused(studioDb, { spaceId: "space-1", paused: true, incrementFault: true });
      expect(() =>
        dispatchDelegation(studioDb, {
          id: "del-s1",
          spaceId: "space-1",
          fromBotId: "bot-lead",
          toBotId: "bot-reviewer",
          projectId: "core-app",
          title: "Blocked on paused space",
          instructions: "Inspect",
          requestId: "req-s1",
        }),
      ).toThrow(/SPACE_PAUSED/);

      for (const healthySpace of ["space-2", "space-3", "space-4"] as const) {
        const dispatched = dispatchDelegation(studioDb, {
          id: `del-${healthySpace}`,
          spaceId: healthySpace,
          fromBotId: "bot-lead",
          toBotId: "bot-reviewer",
          projectId: "core-app",
          title: `Review ${healthySpace}`,
          instructions: "Run checks",
          requestId: `req-${healthySpace}`,
        });
        expect(dispatched.disposition).toBe("created");

        const updated = updateDelegationStatus(studioDb, {
          spaceId: healthySpace,
          delegationId: `del-${healthySpace}`,
          status: "completed",
          receiptSummary: "Verified cleanly",
        });
        expect(updated.status).toBe("completed");
        expect(listSpaceDelegations(studioDb, healthySpace)).toHaveLength(1);
      }

      // Project-level handoff independence: handing off proj-2 does NOT overwrite core-app's handoff.
      createBotThread(studioDb, {
        id: "thread-proj2",
        spaceId: "space-2",
        botId: "bot-lead",
        projectId: "proj-2",
        title: "Project 2 thread",
      });
      handoffProjectThread(studioDb, {
        id: "ho-proj2",
        spaceId: "space-2",
        projectId: "proj-2",
        botId: "bot-lead",
        newThreadId: "thread-proj2",
        readonlyContextSummary: "Proj 2 summary",
        authVersionBound: 1,
      });
      expect(
        getProjectHandoff(studioDb, { spaceId: "space-2", projectId: "core-app", botId: "bot-lead" })
          ?.activeThreadId,
      ).toBe("thread-init-space-2");


      // Secret rejection in memory.
      const syntheticToken = ["gh", "p_", "Z".repeat(28)].join("");
      expect(() =>
        writeBotMemory(studioDb, {
          id: "mem-secret",
          spaceId: "space-2",
          botId: "bot-lead",
          topic: "bad",
          content: syntheticToken,
        }),
      ).toThrow(/SECRET_MATERIAL_REJECTED_IN_MEMORY/);

      // Hidden Bot remains recoverable via includeHidden: true.
      setBotHidden(studioDb, { spaceId: "space-2", botId: "bot-reviewer", hidden: true });
      expect(listSpaceBots(studioDb, "space-2")).toHaveLength(1);
      expect(listSpaceBots(studioDb, "space-2", { includeHidden: true })).toHaveLength(2);

      // Structured cards validate cleanly and degrade gracefully on malformed JSON.
      expect(parseRichReplyCard('{"title":"OK","sections":[{"title":"S1"}]}').ok).toBe(true);
      const badCard = parseQuickChoicesCard("{broken json");
      expect(badCard.ok).toBe(false);
      if (!badCard.ok) expect(badCard.rawFallback).toBe("{broken json");
    } finally {
      studioDb.close();
    }
  });
});
