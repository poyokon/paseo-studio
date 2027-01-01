import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseQuickChoicesCard, parseRichReplyCard } from "../../shared/cards";
import { createAuthorizationGrant, revokeAuthorizationGrant } from "../auth/grants";
import {
  evaluateToolExecution,
  recordSodAction,
  StudioSecretProxy,
} from "../auth/tool-gate";
import { StudioDatabase } from "../db/client";
import { createSpace, listAuthorizedSpaces, setSpacePaused } from "../spaces/service";
import { createBotIdentity, listSpaceBots, setBotHidden } from "./identity";
import { searchBotMemories, writeBotMemory } from "./memory";
import {
  adoptBotThread,
  appendBotMessage,
  createBotThread,
  createReadOnlyRoutine,
  dispatchDelegation,
  getProjectHandoff,
  handoffProjectThread,
  listSpaceDelegations,
  updateDelegationStatus,
  verifyHandoffWriteAuthorization,
} from "./threads";

function setupFourIdenticalSpaces(studioDb: StudioDatabase) {
  const spaceIds = ["space-1", "space-2", "space-3", "space-4"] as const;
  const proxy = new StudioSecretProxy();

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

    proxy.registerHandle({
      handleId: `handle-${spaceId}`,
      spaceId,
      label: "api-key",
      secretValue: `synthetic-value-${spaceId}`,
    });
  }

  return { spaceIds, proxy };
}

describe("M1-5: 4-Space 12-direction zero-crossing isolation, 4-state revocation, SoD, and fault isolation", () => {
  it("enforces zero cross-space leakage across all 12 directed pairs of 4 identical-name Spaces", async () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      const { spaceIds, proxy } = setupFourIdenticalSpaces(studioDb);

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

          // 4. Secret handle isolation: src cannot use dst's secret handle.
          const secretAttempt = await proxy.useSecret(studioDb, {
            spaceId: src,
            handleId: `handle-${dst}`,
            botId: "bot-lead",
            humanPrincipalId: "user-alice",
            resourceRef: "core-app",
            nowIso: "2027-01-01T12:00:00.000Z",
            consumer: () => "should-not-run",
          });
          expect(secretAttempt).toEqual({
            ok: false,
            decision: "denied",
            reason: "SECRET_HANDLE_NOT_FOUND",
          });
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

  it("blocks writes across all 4 lifecycle phases (queued, running, late_callback, recovery) immediately after revocation", async () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      const { proxy } = setupFourIdenticalSpaces(studioDb);

      // Verify valid secret use BEFORE revocation (without ever exposing plaintext outside consumer).
      const before = await proxy.useSecret(studioDb, {
        spaceId: "space-1",
        handleId: "handle-space-1",
        botId: "bot-lead",
        humanPrincipalId: "user-alice",
        resourceRef: "core-app",
        nowIso: "2027-01-01T12:00:00.000Z",
        consumer: (val) => val.length,
      });
      expect(before).toEqual({ ok: true, result: "synthetic-value-space-1".length });

      // Revoke grant -> ALL 4 phases must be denied.
      revokeAuthorizationGrant(studioDb, { spaceId: "space-1", grantId: "grant-alice-space-1" });

      const phases = ["queued", "running", "late_callback", "recovery"] as const;
      for (const phase of phases) {
        const res = await evaluateToolExecution(studioDb, {
          spaceId: "space-1",
          botId: "bot-lead",
          humanPrincipalId: "user-alice",
          toolName: "repo.write",
          resourceRef: "core-app",
          action: "repo.write",
          isWriteOperation: true,
          lifecyclePhase: phase,
          nowIso: "2027-01-01T12:00:00.000Z",
        });
        expect(res.decision).toBe("denied");
        expect(res.reason).toContain(`GRANT_DENIED:${phase}`);
      }

      // Handoff successor write also denied immediately after revocation.
      const handoffWrite = await verifyHandoffWriteAuthorization(studioDb, {
        spaceId: "space-1",
        projectId: "core-app",
        botId: "bot-lead",
        threadId: "thread-init-space-1",
        principalId: "user-alice",
        action: "project.write",
        nowIso: "2027-01-01T12:00:00.000Z",
      });
      expect(handoffWrite.allowed).toBe(false);
    } finally {
      studioDb.close();
    }
  });

  it("blocks same humanPrincipalId wearing a second Bot shell (SoD) and fails closed on hook errors/timeouts", async () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      setupFourIdenticalSpaces(studioDb);

      // Alice authors PR #42 using bot-lead.
      recordSodAction(studioDb, {
        id: "sod-1",
        spaceId: "space-1",
        subjectKey: "core-app#42",
        roleKind: "author",
        botId: "bot-lead",
        humanPrincipalId: "user-alice",
      });

      // Alice tries to review PR #42 wearing a DIFFERENT bot shell (bot-reviewer) -> MUST be denied!
      const selfReviewAttempt = await evaluateToolExecution(studioDb, {
        spaceId: "space-1",
        botId: "bot-reviewer",
        humanPrincipalId: "user-alice",
        toolName: "pr.review",
        resourceRef: "core-app",
        action: "pr.review",
        isWriteOperation: true,
        sodCheck: { subjectKey: "core-app#42", roleKind: "reviewer" },
        nowIso: "2027-01-01T12:00:00.000Z",
      });
      expect(selfReviewAttempt.decision).toBe("denied");
      expect(selfReviewAttempt.reason).toBe("SOD_SAME_HUMAN_PRINCIPAL");

      // Bob reviews PR #42 via bot-reviewer -> allowed.
      const independentReview = await evaluateToolExecution(studioDb, {
        spaceId: "space-1",
        botId: "bot-reviewer",
        humanPrincipalId: "user-bob",
        toolName: "pr.review",
        resourceRef: "core-app",
        action: "pr.review",
        isWriteOperation: true,
        sodCheck: { subjectKey: "core-app#42", roleKind: "reviewer" },
        nowIso: "2027-01-01T12:00:00.000Z",
      });
      expect(independentReview.decision).toBe("allowed");

      // Hook error, timeout, and require_human fallback.
      const hookError = await evaluateToolExecution(studioDb, {
        spaceId: "space-1",
        botId: "bot-reviewer",
        humanPrincipalId: "user-bob",
        toolName: "pr.review",
        resourceRef: "core-app",
        action: "pr.review",
        isWriteOperation: true,
        nowIso: "2027-01-01T12:00:00.000Z",
        decisionHook: () => {
          throw new Error("plugin hook failed");
        },
      });
      expect(hookError.decision).toBe("denied");
      expect(hookError.reason).toBe("TOOL_HOOK_ERROR");

      const hookTimeout = await evaluateToolExecution(studioDb, {
        spaceId: "space-1",
        botId: "bot-reviewer",
        humanPrincipalId: "user-bob",
        toolName: "pr.review",
        resourceRef: "core-app",
        action: "pr.review",
        isWriteOperation: true,
        nowIso: "2027-01-01T12:00:00.000Z",
        hookTimeoutMs: 25,
        decisionHook: () => new Promise(() => undefined),
      });
      expect(hookTimeout.decision).toBe("denied");
      expect(hookTimeout.reason).toBe("TOOL_HOOK_TIMEOUT");

      const humanFallback = await evaluateToolExecution(studioDb, {
        spaceId: "space-1",
        botId: "bot-reviewer",
        humanPrincipalId: "user-bob",
        toolName: "pr.review",
        resourceRef: "core-app",
        action: "pr.review",
        isWriteOperation: true,
        nowIso: "2027-01-01T12:00:00.000Z",
        decisionHook: () => "require_human",
      });
      expect(humanFallback.decision).toBe("requires_human_approval");
    } finally {
      studioDb.close();
    }
  });

  it("isolates single-Space faults/pauses and supports delegation, project-level handoffs, routines, cards, and hidden bots", async () => {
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
      const t2 = adoptBotThread(studioDb, {
        id: "thread-proj2",
        spaceId: "space-2",
        botId: "bot-lead",
        projectId: "proj-2",
        title: "Adopted thread",
        sourceThreadId: "ext-thread-99",
      });
      expect(t2.adoptedFromThreadId).toBe("ext-thread-99");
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

      // Read-only routine registration & write rejection in routine context.
      const routine = createReadOnlyRoutine(studioDb, {
        id: "rt-1",
        spaceId: "space-2",
        botId: "bot-lead",
        name: "Hourly health check",
        scheduleExpr: "0 * * * *",
        prompt: "Inspect status read-only",
      });
      expect(routine.readOnly).toBe(true);

      const routineWrite = await evaluateToolExecution(studioDb, {
        spaceId: "space-2",
        botId: "bot-lead",
        humanPrincipalId: "user-alice",
        toolName: "repo.write",
        resourceRef: "core-app",
        action: "repo.write",
        isWriteOperation: true,
        isRoutineContext: true,
        nowIso: "2027-01-01T12:00:00.000Z",
      });
      expect(routineWrite.decision).toBe("denied");
      expect(routineWrite.reason).toBe("READ_ONLY_WRITE_FORBIDDEN");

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

  it("property test: revoking a Space grant permanently blocks every subsequent random write attempt", async () => {
    const phaseArb = fc.constantFrom("queued", "running", "late_callback", "recovery") as fc.Arbitrary<
      "queued" | "running" | "late_callback" | "recovery"
    >;

    await fc.assert(
      fc.asyncProperty(fc.array(phaseArb, { minLength: 2, maxLength: 6 }), async (phases) => {
        const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
        try {
          setupFourIdenticalSpaces(studioDb);
          revokeAuthorizationGrant(studioDb, { spaceId: "space-3", grantId: "grant-alice-space-3" });
          for (const phase of phases) {
            const res = await evaluateToolExecution(studioDb, {
              spaceId: "space-3",
              botId: "bot-lead",
              humanPrincipalId: "user-alice",
              toolName: "repo.write",
              resourceRef: "core-app",
              action: "repo.write",
              isWriteOperation: true,
              lifecyclePhase: phase,
              nowIso: "2027-01-01T12:00:00.000Z",
            });
            expect(res.decision).toBe("denied");
          }
        } finally {
          studioDb.close();
        }
      }),
      { numRuns: 30 },
    );
  });
});
