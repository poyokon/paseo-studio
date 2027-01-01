import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { sha256Hex } from "./hash";

export const STUDIO_PLUGIN_ID = "paseo-studio";
export const STUDIO_SCREEN_ID = "studio-workbench";

export const spaceIsolationModeSchema = z.enum(["logical", "dedicated_host"]);
export type SpaceIsolationMode = z.infer<typeof spaceIsolationModeSchema>;

export const pipelineProfileSchema = z.enum([
  "solo_autonomous",
  "team_governed",
  "fast_hotfix",
]);
export type PipelineProfile = z.infer<typeof pipelineProfileSchema>;

export const revisionKindSchema = z.enum(["initial", "editorial", "normative"]);
export type RevisionKind = z.infer<typeof revisionKindSchema>;

export const decisionVerdictSchema = z.enum(["fix_now", "ask", "defer", "ship"]);
export type DecisionVerdict = z.infer<typeof decisionVerdictSchema>;

export const decisionBriefStatusSchema = z.enum(["pending", "decided", "superseded"]);
export type DecisionBriefStatus = z.infer<typeof decisionBriefStatusSchema>;

export const executionRunStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "external_unknown",
  "aborted",
]);
export type ExecutionRunStatus = z.infer<typeof executionRunStatusSchema>;

export const verificationOutcomeSchema = z.enum(["passed", "failed", "unverified"]);
export type VerificationOutcome = z.infer<typeof verificationOutcomeSchema>;

export const studioStatusSchema = z.object({
  pluginId: z.string(),
  hostId: z.string(),
  schemaVersion: z.number().int().nonnegative(),
  spaceCount: z.number().int().nonnegative(),
  activeRunCount: z.number().int().nonnegative(),
  pendingBriefCount: z.number().int().nonnegative(),
  uptimeMs: z.number().int().nonnegative(),
});
export type StudioStatus = z.infer<typeof studioStatusSchema>;

export const readStudioStatus = defineRpc({
  name: "studio.status.read",
  input: z.object({}).default({}),
  output: studioStatusSchema,
});

export const submitStudioJob = defineRpc({
  name: "studio.jobs.submit",
  input: z.object({
    spaceId: z.string().min(1),
    requestId: z.string().min(1),
    kind: z.string().min(1),
    payloadJson: z.string().default("{}"),
  }),
  output: z.object({
    jobId: z.string().min(1),
    disposition: z.enum(["queued", "deduplicated"]),
  }),
});

export const spaceSummarySchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  authorityHostId: z.string().min(1),
  isolationMode: spaceIsolationModeSchema,
  defaultProfile: pipelineProfileSchema,
  paused: z.boolean(),
  faultCount: z.number().int().nonnegative(),
});
export type SpaceSummary = z.infer<typeof spaceSummarySchema>;

export const botSummarySchema = z.object({
  id: z.string().min(1),
  spaceId: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(["orchestrator", "specialist"]),
  roleTemplateId: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  thinkingOptionId: z.string().min(1),
  hidden: z.boolean(),
});
export type BotSummary = z.infer<typeof botSummarySchema>;

export const listSpacesRpc = defineRpc({
  name: "studio.spaces.list",
  input: z.object({}).default({}),
  output: z.object({
    spaces: z.array(spaceSummarySchema),
  }),
});

export const safeIdentifierSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/, "Identifier must use alphanumeric, '-' or '_' characters");

export const createSpaceRpc = defineRpc({
  name: "studio.spaces.create",
  input: z.object({
    id: safeIdentifierSchema,
    slug: z.string().min(1),
    name: z.string().min(1),
    isolationMode: spaceIsolationModeSchema.default("logical"),
    defaultProfile: pipelineProfileSchema.default("solo_autonomous"),
  }),
  output: spaceSummarySchema,
});

export const listSpaceBotsRpc = defineRpc({
  name: "studio.bots.list",
  input: z.object({
    spaceId: z.string().min(1),
    includeHidden: z.boolean().default(false),
  }),
  output: z.object({
    bots: z.array(botSummarySchema),
  }),
});

export const createSpaceBotRpc = defineRpc({
  name: "studio.bots.create",
  input: z.object({
    id: z.string().min(1),
    spaceId: z.string().min(1),
    name: z.string().min(1),
    roleTemplateId: z.string().min(1),
  }),
  output: botSummarySchema,
});

export const decisionInboxSummarySchema = z.object({
  briefId: z.string().min(1),
  spaceId: z.string().min(1),
  projectTitle: z.string(),
  milestoneTitle: z.string(),
  executionBaselineRevisionId: z.string(),
  candidateManifestHash: z.string(),
  recommendedVerdict: decisionVerdictSchema,
  passedArtifacts: z.number().int().nonnegative(),
  failedArtifacts: z.number().int().nonnegative(),
  unverifiedArtifacts: z.number().int().nonnegative(),
  totalDurationMs: z.number().int().nonnegative(),
  previewFresh: z.boolean(),
});
export type DecisionInboxSummary = z.infer<typeof decisionInboxSummarySchema>;

export const listPendingBriefsRpc = defineRpc({
  name: "studio.briefs.pending",
  input: z.object({
    spaceId: z.string().optional(),
  }).default({}),
  output: z.object({
    items: z.array(decisionInboxSummarySchema),
  }),
});

export const approveBriefRpc = defineRpc({
  name: "studio.briefs.approve",
  input: z.object({
    spaceId: z.string().min(1),
    briefId: z.string().min(1),
    expectedBaselineRevisionId: z.string().min(1),
    expectedPreviewManifestHash: z.string().min(1),
    verdict: decisionVerdictSchema,
    decidedBy: z.string().min(1),
    note: z.string().optional(),
  }),
  output: z.object({
    approved: z.boolean(),
    reason: z.string(),
  }),
});

export const readSpaceOverviewRpc = defineRpc({
  name: "studio.space.overview",
  input: z.object({
    spaceId: z.string().min(1),
  }),
  output: z.object({
    projectId: z.string().nullable(),
    projectTitle: z.string(),
    latestRevisionId: z.string().nullable(),
    executionBaselineRevisionId: z.string().nullable(),
    milestones: z.array(
      z.object({
        id: z.string(),
        seq: z.number().int(),
        title: z.string(),
        status: z.string(),
        previewManifestHash: z.string().nullable(),
      }),
    ),
    documents: z.array(
      z.object({
        id: z.string(),
        kind: z.string(),
        version: z.number().int(),
        status: z.string(),
        contentPreview: z.string(),
      }),
    ),
    draftProposals: z.array(
      z.object({
        id: z.string(),
        docKind: z.string(),
        source: z.string(),
        sourceRef: z.string(),
        proposedContentPreview: z.string(),
        status: z.string(),
      }),
    ),
    repoBindings: z.array(
      z.object({
        id: z.string(),
        repoSlug: z.string(),
        localPath: z.string(),
        defaultBranch: z.string(),
        deliveryAdapter: z.string(),
      }),
    ),
    todos: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        status: z.string(),
      }),
    ),
    pendingDraftProposalCount: z.number().int().nonnegative(),
    openAlertCount: z.number().int().nonnegative(),
    activeWorktreeCount: z.number().int().nonnegative(),
  }),
});

export const toggleSpacePausedRpc = defineRpc({
  name: "studio.spaces.set_paused",
  input: z.object({
    spaceId: z.string().min(1),
    paused: z.boolean(),
  }),
  output: spaceSummarySchema,
});

export const createProjectRpc = defineRpc({
  name: "studio.projects.create",
  input: z.object({
    id: z.string().min(1),
    spaceId: z.string().min(1),
    title: z.string().min(1),
    mode: z.enum(["project", "fast_hotfix"]).default("project"),
  }),
  output: z.object({
    id: z.string(),
    spaceId: z.string(),
    title: z.string(),
    phase: z.string(),
  }),
});

export const saveDraftDocRpc = defineRpc({
  name: "studio.docs.save_draft",
  input: z.object({
    id: z.string().min(1),
    spaceId: z.string().min(1),
    projectId: z.string().min(1),
    kind: z.enum(["overview", "architecture", "adr", "lint_contract", "acceptance"]),
    content: z.string().min(1),
  }),
  output: z.object({
    id: z.string(),
    version: z.number().int(),
    status: z.string(),
    contentHash: z.string(),
  }),
});

export const freezeRevisionRpc = defineRpc({
  name: "studio.revisions.freeze",
  input: z.object({
    revisionId: z.string().min(1),
    spaceId: z.string().min(1),
    projectId: z.string().min(1),
    revisionKind: revisionKindSchema,
    milestoneTitle: z.string().min(1).default("Milestone 1"),
    issueTitle: z.string().min(1).default("Core Deliverable"),
    frozenBy: z.string().min(1).default("studio-operator"),
  }),
  output: z.object({
    revisionId: z.string(),
    revisionSeq: z.number().int(),
    executionBaselineChanged: z.boolean(),
  }),
});

export const createSpaceTodoRpc = defineRpc({
  name: "studio.todos.create",
  input: z.object({
    id: z.string().min(1),
    spaceId: z.string().min(1),
    title: z.string().min(1),
  }),
  output: z.object({
    id: z.string(),
    title: z.string(),
    status: z.string(),
  }),
});

export const grantDeliveryAuthorizationRpc = defineRpc({
  name: "studio.auth.grant_delivery",
  input: z.object({
    spaceId: z.string().min(1),
    projectId: z.string().min(1),
    principalId: z.string().min(1),
    ttlMinutes: z.number().int().min(1).max(60).default(10),
  }),
  output: z.object({
    grantId: z.string(),
    expiresAt: z.string(),
  }),
});

export const bindProjectRepoRpc = defineRpc({
  name: "studio.projects.bind_repo",
  input: z.object({
    id: z.string().min(1).default("repo-primary"),
    spaceId: z.string().min(1),
    projectId: z.string().min(1),
    repoSlug: z.string().min(1),
    localPath: z.string().min(1),
    defaultBranch: z.string().min(1).default("main"),
    deliveryAdapter: z.enum(["direct_merge", "github_pr", "gitea_pr"]).default("direct_merge"),
  }),
  output: z.object({
    id: z.string(),
    repoSlug: z.string(),
    localPath: z.string(),
    defaultBranch: z.string(),
  }),
});

export const realRunSnapshotSchema = z.object({
  runId: z.string(),
  spaceId: z.string(),
  projectId: z.string(),
  milestoneId: z.string(),
  repoBindingId: z.string(),
  worktreeId: z.string(),
  worktreePath: z.string(),
  branchName: z.string(),
  baseSha: z.string(),
  candidateSha: z.string().nullable(),
  candidateManifestHash: z.string().nullable(),
  fencingToken: z.number().int(),
  agentId: z.string().nullable(),
  provider: z.string(),
  stage: z.enum([
    "worktree",
    "coding",
    "verifying",
    "preview",
    "awaiting_decision",
    "delivered",
    "failed",
  ]),
  status: z.enum(["running", "completed", "failed"]),
  changedFiles: z.array(z.string()),
  previewUrl: z.string().nullable(),
  previewPort: z.number().int().nullable(),
  briefId: z.string().nullable(),
  passedArtifacts: z.number().int().nonnegative(),
  failedArtifacts: z.number().int().nonnegative(),
  error: z.string().nullable(),
  startedAt: z.string(),
  updatedAt: z.string(),
});
export type RealRunSnapshotDto = z.infer<typeof realRunSnapshotSchema>;

export const dispatchRealMilestoneRpc = defineRpc({
  name: "studio.execution.dispatch_real",
  input: z.object({
    parentThreadId: z.string().min(1).optional(),
    spaceId: safeIdentifierSchema,
    projectId: z.string().min(1),
    milestoneId: z.string().min(1),
    authorityUserId: z.string().min(1).default("studio-operator"),
    provider: z.string().min(1).default("codex/gpt-6-luna"),
    modeId: z.string().optional(),
    thinkingOptionId: z.string().optional(),
    taskPrompt: z.string().optional(),
    agentTimeoutMs: z.number().int().positive().optional(),
  }),
  output: realRunSnapshotSchema,
});

export const readRealRunRpc = defineRpc({
  name: "studio.execution.read_run",
  input: z.object({
    spaceId: z.string().min(1),
    runId: z.string().min(1),
  }),
  output: z.object({
    run: realRunSnapshotSchema.nullable(),
  }),
});

export const listRealRunsRpc = defineRpc({
  name: "studio.execution.list_runs",
  input: z.object({
    spaceId: z.string().min(1),
  }),
  output: z.object({
    runs: z.array(realRunSnapshotSchema),
  }),
});

export const shipApprovedMergeRpc = defineRpc({
  name: "studio.delivery.ship_merge",
  input: z.object({
    spaceId: z.string().min(1),
    runId: z.string().min(1),
    principalId: z.string().min(1).default("studio-operator"),
  }),
  output: z.object({
    delivered: z.boolean(),
    reason: z.string(),
    mergedCommitSha: z.string().nullable(),
    worktreeCleaned: z.boolean(),
    cleanupWarning: z.string().nullable(),
    agentArchived: z.boolean(),
  }),
});

export const botThreadSummarySchema = z.object({
  threadId: z.string(),
  spaceId: z.string(),
  botId: z.string(),
  botName: z.string(),
  projectId: z.string().nullable(),
  title: z.string(),
  status: z.enum(["active", "handed_off", "archived"]),
  turnStatus: z.enum(["idle", "running", "failed"]),
  lastError: z.string().nullable(),
  paseoAgentId: z.string().nullable(),
  messageCount: z.number().int().nonnegative(),
  updatedAt: z.string(),
});
export type BotThreadSummaryDto = z.infer<typeof botThreadSummarySchema>;

export const botMessageViewSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  senderKind: z.enum(["human", "bot", "system"]),
  senderId: z.string(),
  body: z.string(),
  cardJson: z.string().nullable(),
  createdAt: z.string(),
});
export type BotMessageViewDto = z.infer<typeof botMessageViewSchema>;

export const createBotThreadRpc = defineRpc({
  name: "studio.chat.create_thread",
  input: z.object({
    spaceId: safeIdentifierSchema,
    botId: z.string().min(1),
    projectId: z.string().nullable().optional(),
    title: z.string().min(1),
  }),
  output: botThreadSummarySchema,
});

export const listBotThreadsRpc = defineRpc({
  name: "studio.chat.list_threads",
  input: z.object({
    spaceId: z.string().min(1),
    botId: z.string().optional(),
    projectId: z.string().optional(),
  }),
  output: z.object({
    threads: z.array(botThreadSummarySchema),
  }),
});

export const threadTaskSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  kind: z.enum(["delegation", "run"]),
  title: z.string(),
  owner: z.string(),
  stage: z.string(),
  startedAt: z.string(),
  updatedAt: z.string(),
  steps: z.array(z.object({ stage: z.string(), at: z.string() })),
  receipt: z.string().nullable(),
  error: z.string().nullable(),
  files: z.array(z.string()),
  branch: z.string().nullable(),
  commit: z.string().nullable(),
  previewUrl: z.string().nullable(),
  checks: z.array(z.object({ kind: z.string(), outcome: z.string(), count: z.number() })),
});
export type ThreadTask = z.infer<typeof threadTaskSchema>;

const tokenCounts = z.object({
  input: z.number().nullable(),
  cached: z.number().nullable(),
  output: z.number().nullable(),
});
const sessionUsageSchema = tokenCounts.extend({ sessions:z.number(), reported:z.number() });
export type SessionUsage = z.infer<typeof sessionUsageSchema>;
const workerLogSchema = tokenCounts.extend({
  cumulative: z.boolean(),
  instructions: z.string().nullable(),
  entries: z.array(z.object({
    kind:z.enum(["assistant","tool"]), text:z.string(), at:z.string(), status:z.string().optional(),
  })),
  truncated:z.boolean(),
});
export type WorkerLog = z.infer<typeof workerLogSchema>;
export const readWorkerLogRpc = defineRpc({
  name: "studio.chat.worker_log",
  input: z.object({spaceId:safeIdentifierSchema,threadId:z.string().min(1),taskId:z.string().min(1)}),
  output: workerLogSchema,
});

export const readBotThreadRpc = defineRpc({
  name: "studio.chat.read_thread",
  input: z.object({
    spaceId: z.string().min(1),
    threadId: z.string().min(1),
  }),
  output: z.object({
    thread: botThreadSummarySchema.nullable(),
    messages: z.array(botMessageViewSchema),
    tasks: z.array(threadTaskSchema),
    usage: sessionUsageSchema,
  }),
});

export const previewPlanningContextRpc = defineRpc({
  name: "studio.chat.preview_context",
  input: z.object({
    spaceId: safeIdentifierSchema,
    projectId: z.string().min(1),
    threadId: z.string().min(1),
    bindingId: z.string().min(1),
    files: z.array(z.string().min(1).max(160)).max(5),
    includeCi: z.boolean(),
  }),
  output: z.object({ id: z.string(), text: z.string() }),
});

export const sendBotChatMessageRpc = defineRpc({
  name: "studio.chat.send_message",
  input: z.object({
    spaceId: safeIdentifierSchema,
    threadId: z.string().min(1),
    senderId: z.string().min(1).default("studio-operator"),
    contextId: z.string().uuid().optional(),
    body: z.string().min(1),
    timeoutMs: z.number().int().positive().optional(),
  }),
  output: z.object({
    userMessageId: z.string(),
    turnStatus: z.literal("running"),
    paseoAgentId: z.string(),
  }),
});

export const handoffBotThreadRpc = defineRpc({
  name: "studio.chat.handoff_thread",
  input: z.object({
    spaceId: safeIdentifierSchema,
    projectId: z.string().min(1),
    botId: z.string().min(1),
    newTitle: z.string().min(1),
    readonlyContextSummary: z.string().min(1),
  }),
  output: botThreadSummarySchema,
});

export const delegateBotTaskRpc = defineRpc({
  name: "studio.chat.delegate",
  input: z.object({
    spaceId: safeIdentifierSchema,
    fromBotId: z.string().min(1),
    toBotId: z.string().min(1),
    projectId: z.string().nullable().optional(),
    parentThreadId: z.string().min(1).nullable().optional(),
    title: z.string().min(1),
    instructions: z.string().min(1),
    timeoutMs: z.number().int().positive().optional(),
  }),
  output: z.object({
    delegationId: z.string(),
    status: z.string(),
  }),
});

export const listDelegationsRpc = defineRpc({
  name: "studio.chat.list_delegations",
  input: z.object({
    spaceId: z.string().min(1),
  }),
  output: z.object({
    delegations: z.array(
      z.object({
        id: z.string(),
        fromBotId: z.string(),
        toBotId: z.string(),
        title: z.string(),
        status: z.string(),
        receiptSummary: z.string().nullable(),
        updatedAt: z.string(),
      }),
    ),
  }),
});

export const readPlanDocumentRpc = defineRpc({
  name: "studio.docs.read_document",
  input: z.object({
    spaceId: safeIdentifierSchema,
    projectId: z.string().min(1),
    docId: z.string().min(1),
    version: z.number().int().positive(),
  }),
  output: z.object({ kind: z.string(), content: z.string(), hash: z.string() }),
});

export const readDraftProposalRpc = defineRpc({
  name: "studio.docs.read_proposal",
  input: z.object({
    spaceId: safeIdentifierSchema,
    projectId: z.string().min(1),
    proposalId: z.string().min(1),
  }),
  output: z.object({ kind: z.string(), content: z.string(), hash: z.string() }),
});

export const reviewDraftProposalRpc = defineRpc({
  name: "studio.docs.review_proposal",
  input: z.object({
    spaceId: z.string().min(1),
    projectId: z.string().min(1),
    proposalId: z.string().min(1),
    decision: z.enum(["accept", "reject"]),
    expectedContentHash: z.string().min(1),
    targetDocId: z.string().optional(),
  }),
  output: z.object({
    reviewed: z.boolean(),
    status: z.enum(["accepted", "rejected"]),
    createdDocId: z.string().nullable(),
    createdDocVersion: z.number().int().nullable(),
  }),
});

/**
 * Computes a deterministic SHA-256 hash over an ordered multi-repo manifest.
 * Any commit change in any bound repository produces a distinct hash.
 */
export function computeCandidateManifestHash(commitShaByRepo: Record<string, string>): string {
  const entries = Object.entries(commitShaByRepo)
    .map(([repoBindingId, commitSha]) => [repoBindingId.trim(), commitSha.trim()] as const)
    .filter(([repoBindingId, commitSha]) => repoBindingId.length > 0 && commitSha.length > 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  if (entries.length === 0) {
    throw new Error("candidate manifest must include at least one repoBindingId -> commitSha entry");
  }

  return sha256Hex(JSON.stringify(entries));
}

export interface RunBusinessKeyInput {
  spaceId: string;
  executionBaselineRevisionId: string;
  targetKey: string;
  stage: string;
  attemptNo: number;
}

export function buildRunBusinessKey(input: RunBusinessKeyInput): string {
  return JSON.stringify([
    input.spaceId,
    input.executionBaselineRevisionId,
    input.targetKey,
    input.stage,
    input.attemptNo,
  ]);
}

export interface ExternalActionKeyInput {
  spaceId: string;
  executionBaselineRevisionId: string;
  milestoneId: string;
  actionType: string;
  targetKey: string;
  candidateManifestHash: string;
}

/**
 * Stable external operation deduplication key scoped by concrete targetKey
 * (repository binding, environment, or release target) so multi-repo actions
 * in the same milestone never collide while retries on the same target keep the same key.
 */
export function buildExternalActionKey(input: ExternalActionKeyInput): string {
  return sha256Hex(
    JSON.stringify([
      input.spaceId,
      input.executionBaselineRevisionId,
      input.milestoneId,
      input.actionType,
      input.targetKey,
      input.candidateManifestHash,
    ]),
  );
}
