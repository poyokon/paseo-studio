import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { StudioBotChatRuntime } from "./server/bots/chat-runtime";
import { createBotIdentity, listSpaceBots } from "./server/bots/identity";
import { readWorkerLog, threadUsage } from "./server/bots/session-history";
import { readThreadTasks } from "./server/bots/thread-tasks";
import { listSpaceDelegations } from "./server/bots/threads";
import { approveDecisionBrief } from "./server/orchestration/idempotency";
import { StudioRealExecutor } from "./server/orchestration/real-executor";
import {
  listDraftProposals,
  readPendingProposal,
  reviewDraftProposal,
} from "./server/projects/docs-sync";
import {
  createDraftDocumentVersion,
  createProject,
  freezeProjectRevision,
  listLatestProjectDocuments,
  listProjectRepoBindings,
} from "./server/projects/service";
import { StudioRuntime } from "./server/runtime/lifecycle";
import { createSpace, listAuthorizedSpaces, setSpacePaused } from "./server/spaces/service";
import { createTodo, listScopedTodos } from "./server/tools/personal-tools";
import {
  approveBriefRpc,
  bindProjectRepoRpc,
  createBotThreadRpc,
  createProjectRpc,
  createSpaceBotRpc,
  createSpaceRpc,
  createSpaceTodoRpc,
  type DecisionInboxSummary,
  delegateBotTaskRpc,
  dispatchRealMilestoneRpc,
  freezeRevisionRpc,
  grantDeliveryAuthorizationRpc,
  handoffBotThreadRpc,
  listBotThreadsRpc,
  listDelegationsRpc,
  listPendingBriefsRpc,
  listRealRunsRpc,
  listSpaceBotsRpc,
  listSpacesRpc,
  readBotThreadRpc,
  readWorkerLogRpc,
  readDraftProposalRpc,
  readPlanDocumentRpc,
  readRealRunRpc,
  readSpaceOverviewRpc,
  readStudioStatus,
  reviewDraftProposalRpc,
  saveDraftDocRpc,
  previewPlanningContextRpc,
  sendBotChatMessageRpc,
  shipApprovedMergeRpc,
  submitStudioJob,
  toggleSpacePausedRpc,
} from "./shared/studio";

export default function contribute(server: PluginServerContext) {
  const runtime = new StudioRuntime({
    dbPath: join(server.dataDir, "studio.db"),
    hostId: server.host.id,
  });
  const realExecutor = new StudioRealExecutor({
    studioDb: runtime.studioDb,
    worktreesBaseDir: join(server.dataDir, "worktrees"),
  });
  const botChat = new StudioBotChatRuntime({
    studioDb: runtime.studioDb,
    sessionsBaseDir: join(server.dataDir, "bot-sessions"),
  });

  // Reconcile any in-flight runs and bot turns left over from a prior plugin reload or host restart.
  realExecutor.recoverOnStartup();
  botChat.recoverOnStartup();

  server.handle(readStudioStatus, () => runtime.readStatus());
  server.handle(submitStudioJob, (input) => runtime.submitJob(input));

  server.handle(listSpacesRpc, () => ({
    spaces: listAuthorizedSpaces(runtime.studioDb).map((space) => ({
      id: space.id,
      slug: space.slug,
      name: space.name,
      authorityHostId: space.authorityHostId,
      isolationMode: space.isolationMode,
      defaultProfile: space.defaultProfile,
      paused: space.paused,
      faultCount: space.faultCount,
    })),
  }));

  server.handle(createSpaceRpc, (input) => {
    const space = createSpace(runtime.studioDb, input);
    return {
      id: space.id,
      slug: space.slug,
      name: space.name,
      authorityHostId: space.authorityHostId,
      isolationMode: space.isolationMode,
      defaultProfile: space.defaultProfile,
      paused: space.paused,
      faultCount: space.faultCount,
    };
  });

  server.handle(toggleSpacePausedRpc, ({ spaceId, paused }) => {
    const space = setSpacePaused(runtime.studioDb, { spaceId, paused });
    return {
      id: space.id,
      slug: space.slug,
      name: space.name,
      authorityHostId: space.authorityHostId,
      isolationMode: space.isolationMode,
      defaultProfile: space.defaultProfile,
      paused: space.paused,
      faultCount: space.faultCount,
    };
  });

  server.handle(listSpaceBotsRpc, ({ spaceId, includeHidden }) => ({
    bots: listSpaceBots(runtime.studioDb, spaceId, { includeHidden }).map((bot) => ({
      id: bot.id,
      spaceId: bot.spaceId,
      name: bot.name,
      kind: bot.kind,
      roleTemplateId: bot.roleTemplateId,
      provider: bot.provider,
      model: bot.model,
      thinkingOptionId: bot.thinkingOptionId,
      hidden: bot.hidden,
    })),
  }));

  server.handle(createSpaceBotRpc, (input) => {
    const bot = createBotIdentity(runtime.studioDb, input);
    return {
      id: bot.id,
      spaceId: bot.spaceId,
      name: bot.name,
      kind: bot.kind,
      roleTemplateId: bot.roleTemplateId,
      provider: bot.provider,
      model: bot.model,
      thinkingOptionId: bot.thinkingOptionId,
      hidden: bot.hidden,
    };
  });

  server.handle(createProjectRpc, (input) => {
    const project = createProject(runtime.studioDb, input);
    return {
      id: project.id,
      spaceId: project.spaceId,
      title: project.title,
      phase: project.phase,
    };
  });

  server.handle(saveDraftDocRpc, (input) => {
    const doc = createDraftDocumentVersion(runtime.studioDb, input);
    return {
      id: doc.id,
      version: doc.version,
      status: doc.status,
      contentHash: doc.contentHash,
    };
  });

  server.handle(freezeRevisionRpc, (input) => {
    const msId = `ms-${input.projectId}-1`;
    const issId = `iss-${input.projectId}-1`;
    const result = freezeProjectRevision(runtime.studioDb, {
      revisionId: input.revisionId,
      spaceId: input.spaceId,
      projectId: input.projectId,
      revisionKind: input.revisionKind,
      taskTree: [
        {
          id: msId,
          seq: 1,
          title: input.milestoneTitle,
          dependsOnMilestoneIds: [],
          acceptanceCriteria: ["Hard guardrails & deterministic checks pass"],
          issues: [{ id: issId, title: input.issueTitle, dependsOnIssueIds: [] }],
        },
      ],
      frozenBy: input.frozenBy,
    });
    return {
      revisionId: result.revision.id,
      revisionSeq: result.revision.revisionSeq,
      executionBaselineChanged: result.executionBaselineChanged,
    };
  });

  server.handle(createSpaceTodoRpc, ({ id, spaceId, title }) => {
    const todo = createTodo(runtime.studioDb, { id, spaceScope: spaceId, title });
    return { id: todo.id, title: todo.title, status: todo.status };
  });

  server.handle(grantDeliveryAuthorizationRpc, (input) =>
    realExecutor.grantDeliveryAuthorization(input),
  );

  server.handle(bindProjectRepoRpc, (input) => realExecutor.bindProjectRepository(input));

  server.handle(dispatchRealMilestoneRpc, (input) =>
    realExecutor.dispatchMilestoneExecution(server.paseo, input),
  );

  server.handle(readRealRunRpc, ({ spaceId, runId }) => ({
    run: realExecutor.getRun(spaceId, runId),
  }));

  server.handle(listRealRunsRpc, ({ spaceId }) => ({
    runs: realExecutor.listRunsForSpace(spaceId),
  }));

  server.handle(shipApprovedMergeRpc, (input) => realExecutor.shipApprovedLocalMerge(input));

  server.handle(createBotThreadRpc, (input) => botChat.createThread(input));
  server.handle(listBotThreadsRpc, (input) => ({ threads: botChat.listThreads(input) }));
  server.handle(readBotThreadRpc, (input) => ({
    ...botChat.readThreadState(input),
    tasks: readThreadTasks(runtime.studioDb, input.spaceId, input.threadId),
    usage: threadUsage(runtime.studioDb, input.spaceId, input.threadId),
  }));
  server.handle(readWorkerLogRpc, (input) => readWorkerLog(runtime.studioDb, input));
  server.handle(previewPlanningContextRpc, (input) => botChat.planning.preview(runtime.studioDb, input));
  server.handle(sendBotChatMessageRpc, (input) => botChat.sendMessage(server.paseo, input));
  server.handle(handoffBotThreadRpc, (input) => botChat.handoffThread(input));
  server.handle(delegateBotTaskRpc, (input) => botChat.executeDelegation(server.paseo, input));
  server.handle(listDelegationsRpc, ({ spaceId }) => ({
    delegations: listSpaceDelegations(runtime.studioDb, spaceId).map((d) => ({
      id: d.id,
      fromBotId: d.fromBotId,
      toBotId: d.toBotId,
      title: d.title,
      status: d.status,
      receiptSummary: d.receiptSummary,
      updatedAt: d.updatedAt,
    })),
  }));
  server.handle(readPlanDocumentRpc, (input) => {
    runtime.studioDb.assertSpaceWriteAuthority(input.spaceId);
    const doc = listLatestProjectDocuments(runtime.studioDb, input)
      .find(d => d.id === input.docId && d.version === input.version);
    if (!doc) throw new Error("PLAN_DOCUMENT_CHANGED");
    return { kind: doc.kind, content: doc.content, hash: doc.contentHash };
  });
  server.handle(readDraftProposalRpc, (input) => readPendingProposal(runtime.studioDb, input));
  server.handle(reviewDraftProposalRpc, (input) => reviewDraftProposal(runtime.studioDb, input));

  server.handle(listPendingBriefsRpc, ({ spaceId }) => {
    const allowedSpaces = spaceId
      ? listAuthorizedSpaces(runtime.studioDb, { allowedSpaceIds: [spaceId] })
      : listAuthorizedSpaces(runtime.studioDb);

    const items: DecisionInboxSummary[] = [];
    for (const space of allowedSpaces) {
      const rows = runtime.studioDb.db
        .prepare(
          `SELECT b.id AS brief_id, b.space_id, b.execution_baseline_revision_id,
                  b.candidate_manifest_hash, b.payload_json,
                  p.title AS project_title, m.title AS milestone_title,
                  m.preview_manifest_hash
           FROM decision_briefs b
           INNER JOIN projects p ON p.space_id = b.space_id AND p.id = b.project_id
           INNER JOIN milestones m ON m.space_id = b.space_id AND m.id = b.milestone_id
           WHERE b.space_id = ? AND b.status = 'pending'
           ORDER BY b.created_at DESC`,
        )
        .all(space.id) as Array<{
        brief_id: string;
        space_id: string;
        execution_baseline_revision_id: string;
        candidate_manifest_hash: string;
        payload_json: string;
        project_title: string;
        milestone_title: string;
        preview_manifest_hash: string | null;
      }>;

      for (const row of rows) {
        const parsed = JSON.parse(row.payload_json) as {
          observedBehavior?: {
            hostVerifiedMetrics?: {
              passedCount?: number;
              failedCount?: number;
              unverifiedCount?: number;
              totalDurationMs?: number;
            };
          };
          verdictAndActions?: { recommendedVerdict?: "fix_now" | "ask" | "defer" | "ship" };
        };
        const metrics = parsed.observedBehavior?.hostVerifiedMetrics;
        items.push({
          briefId: row.brief_id,
          spaceId: row.space_id,
          projectTitle: row.project_title,
          milestoneTitle: row.milestone_title,
          executionBaselineRevisionId: row.execution_baseline_revision_id,
          candidateManifestHash: row.candidate_manifest_hash,
          recommendedVerdict: parsed.verdictAndActions?.recommendedVerdict ?? "ask",
          passedArtifacts: Number(metrics?.passedCount ?? 0),
          failedArtifacts: Number(metrics?.failedCount ?? 0),
          unverifiedArtifacts: Number(metrics?.unverifiedCount ?? 0),
          totalDurationMs: Number(metrics?.totalDurationMs ?? 0),
          previewFresh: row.preview_manifest_hash === row.candidate_manifest_hash,
        });
      }
    }

    return { items };
  });

  server.handle(approveBriefRpc, (input) => approveDecisionBrief(runtime.studioDb, input));

  server.handle(readSpaceOverviewRpc, ({ spaceId }) => {
    const project = runtime.studioDb.db
      .prepare(
        `SELECT id, title, latest_revision_id, execution_baseline_revision_id
         FROM projects
         WHERE space_id = ?
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(spaceId) as
      | {
          id: string;
          title: string;
          latest_revision_id: string | null;
          execution_baseline_revision_id: string | null;
        }
      | undefined;

    const milestones = project
      ? (runtime.studioDb.db
          .prepare(
            `SELECT id, seq, title, status, preview_manifest_hash
             FROM milestones
             WHERE space_id = ? AND project_id = ?
             ORDER BY seq ASC`,
          )
          .all(spaceId, project.id) as Array<{
          id: string;
          seq: number;
          title: string;
          status: string;
          preview_manifest_hash: string | null;
        }>).map((m) => ({
          id: m.id,
          seq: m.seq,
          title: m.title,
          status: m.status,
          previewManifestHash: m.preview_manifest_hash,
        }))
      : [];

    const docs = project
      ? listLatestProjectDocuments(runtime.studioDb, { spaceId, projectId: project.id }).map(
          (doc) => ({
            id: doc.id,
            kind: doc.kind,
            version: doc.version,
            status: doc.status,
            contentPreview: doc.content.slice(0, 240),
          }),
        )
      : [];

    const repoBindings = project
      ? listProjectRepoBindings(runtime.studioDb, { spaceId, projectId: project.id }).map((b) => ({
          id: b.id,
          repoSlug: b.repoSlug,
          localPath: b.localPath,
          defaultBranch: b.defaultBranch,
          deliveryAdapter: b.deliveryAdapter,
        }))
      : [];

    const rawProposals = project
      ? listDraftProposals(runtime.studioDb, { spaceId, projectId: project.id })
      : [];
    const draftProposals = rawProposals.map((p) => ({
      id: p.id,
      docKind: p.docKind,
      source: p.source,
      sourceRef: p.sourceRef,
      proposedContentPreview: p.proposedContent.slice(0, 240),
      status: p.status,
    }));
    const pendingProposals = rawProposals.filter((p) => p.status === "pending").length;

    const alertRow = runtime.studioDb.db
      .prepare(
        `SELECT COUNT(*) AS c FROM observability_events
         WHERE space_id = ? AND status = 'open'`,
      )
      .get(spaceId) as { c: number };

    const wtRow = runtime.studioDb.db
      .prepare(
        `SELECT COUNT(*) AS c FROM workspace_worktrees
         WHERE space_id = ? AND status = 'active'`,
      )
      .get(spaceId) as { c: number };

    const todos = listScopedTodos(runtime.studioDb, spaceId).map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
    }));

    return {
      projectId: project?.id ?? null,
      projectTitle: project?.title ?? "No Active Project",
      latestRevisionId: project?.latest_revision_id ?? null,
      executionBaselineRevisionId: project?.execution_baseline_revision_id ?? null,
      milestones,
      documents: docs,
      draftProposals,
      repoBindings,
      todos,
      pendingDraftProposalCount: pendingProposals,
      openAlertCount: Number(alertRow.c ?? 0),
      activeWorktreeCount: Number(wtRow.c ?? 0),
    };
  });

  return async () => {
    botChat.close();
    await realExecutor.close();
    runtime.close();
  };
}
