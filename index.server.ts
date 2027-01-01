import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createBotIdentity, listSpaceBots } from "./server/bots/identity";
import { approveDecisionBrief } from "./server/orchestration/idempotency";
import { listDraftProposals } from "./server/projects/docs-sync";
import { listLatestProjectDocuments } from "./server/projects/service";
import { StudioRuntime } from "./server/runtime/lifecycle";
import { createSpace, listAuthorizedSpaces } from "./server/spaces/service";
import {
  approveBriefRpc,
  createSpaceBotRpc,
  createSpaceRpc,
  type DecisionInboxSummary,
  listPendingBriefsRpc,
  listSpaceBotsRpc,
  listSpacesRpc,
  readSpaceOverviewRpc,
  readStudioStatus,
  submitStudioJob,
} from "./shared/studio";

export default function contribute(server: PluginServerContext) {
  const runtime = new StudioRuntime({
    dbPath: join(server.dataDir, "studio.db"),
    hostId: server.host.id,
  });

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

    const pendingProposals = project
      ? listDraftProposals(runtime.studioDb, { spaceId, projectId: project.id }).filter(
          (p) => p.status === "pending",
        ).length
      : 0;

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

    return {
      projectTitle: project?.title ?? "No Active Project",
      latestRevisionId: project?.latest_revision_id ?? null,
      executionBaselineRevisionId: project?.execution_baseline_revision_id ?? null,
      documents: docs,
      pendingDraftProposalCount: pendingProposals,
      openAlertCount: Number(alertRow.c ?? 0),
      activeWorktreeCount: Number(wtRow.c ?? 0),
    };
  });

  return () => {
    runtime.close();
  };
}
