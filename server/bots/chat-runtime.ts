import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { findRoleTemplate } from "../../shared/templates";
import type { StudioDatabase } from "../db/client";
import {
  type CrossCheckReviewerReport,
  type PreFreezeCrossCheckResult,
  recordPreFreezeCrossCheck,
  type ReviewerFinding,
} from "../projects/cross-check";
import { submitCoCreationDraftProposal } from "../projects/docs-sync";
import {
  listLatestProjectDocuments,
  type ProjectDocKind,
} from "../projects/service";
import { assertSpaceOperational, listAuthorizedSpaces } from "../spaces/service";
import { resolvePathWithinRoot } from "../workspaces/selector";
import { getBotIdentity, isBotAllowedForProject } from "./identity";
import { searchBotMemories } from "./memory";
import {
  appendBotMessage,
  createBotThread,
  dispatchDelegation,
  getProjectHandoff,
  handoffProjectThread,
  updateDelegationStatus,
} from "./threads";

export interface BotThreadSessionSummary {
  threadId: string;
  spaceId: string;
  botId: string;
  botName: string;
  projectId: string | null;
  title: string;
  status: "active" | "handed_off" | "archived";
  turnStatus: "idle" | "running" | "failed";
  lastError: string | null;
  paseoAgentId: string | null;
  messageCount: number;
  updatedAt: string;
}

export interface BotMessageView {
  id: string;
  threadId: string;
  senderKind: "human" | "bot" | "system";
  senderId: string;
  body: string;
  cardJson: string | null;
  createdAt: string;
}

export interface BotChatSessionHandle {
  agentId: string;
  waitForFinish: (timeoutMs?: number) => Promise<{
    status: string;
    lastMessage?: string | null;
    error?: string | null;
  }>;
  archive: () => Promise<void>;
}

export interface BotChatRuntimeDeps {
  spawnChatAgent?: (params: {
    paseo: PaseoApi;
    cwd: string;
    provider: string;
    thinkingOptionId?: string;
    title: string;
    prompt: string;
    labels: Record<string, string>;
    metadata: Record<string, string>;
  }) => Promise<BotChatSessionHandle>;
}

const SAFE_SPACE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const VALID_DOC_KINDS = new Set<ProjectDocKind>([
  "overview",
  "architecture",
  "adr",
  "lint_contract",
  "acceptance",
]);

function assertSafeSpaceId(spaceId: string): void {
  if (!SAFE_SPACE_ID_RE.test(spaceId)) {
    throw new Error("INVALID_SPACE_ID");
  }
}

async function defaultSpawnChatAgent(params: {
  paseo: PaseoApi;
  cwd: string;
  provider: string;
  thinkingOptionId?: string;
  title: string;
  prompt: string;
  labels: Record<string, string>;
  metadata: Record<string, string>;
}): Promise<BotChatSessionHandle> {
  // Never hardcode full-access for conversational / co-creation Bots.
  const handle = await params.paseo.agents.create({
    cwd: params.cwd,
    config: {
      provider: params.provider,
      ...(params.thinkingOptionId ? { thinkingOptionId: params.thinkingOptionId } : {}),
    },
    title: params.title,
    prompt: params.prompt,
    background: true,
    labels: params.labels,
    metadata: params.metadata,
  });

  return {
    agentId: handle.id,
    waitForFinish: async (timeoutMs?: number) => {
      const res = await handle.waitForFinish(timeoutMs ?? 180_000);
      return {
        status: res.status,
        lastMessage: res.lastMessage ?? null,
        error: res.error ?? null,
      };
    },
    archive: async () => {
      await handle.archive();
    },
  };
}

/**
 * Extracts optional fenced ```reply / ```choices cards and ```studio-doc:<kind> draft proposals
 * from a Bot's response text without ever mutating frozen documents.
 */
export function parseBotReplyDirectives(rawText: string): {
  cleanBody: string;
  cardKind?: "reply" | "choices";
  rawCardJson?: string;
  docProposals: Array<{ docKind: ProjectDocKind; content: string }>;
} {
  let cardKind: "reply" | "choices" | undefined;
  let rawCardJson: string | undefined;
  const docProposals: Array<{ docKind: ProjectDocKind; content: string }> = [];

  const cardRe = /```(reply|choices)\s*\n([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = cardRe.exec(rawText)) !== null) {
    const kind = match[1]?.toLowerCase();
    const body = match[2]?.trim();
    if ((kind === "reply" || kind === "choices") && body && !rawCardJson) {
      cardKind = kind;
      rawCardJson = body;
    }
  }

  const docRe = /```studio-doc:([a-z_]+)\s*\n([\s\S]*?)```/gi;
  while ((match = docRe.exec(rawText)) !== null) {
    const kind = match[1]?.toLowerCase() as ProjectDocKind;
    const content = match[2]?.trim();
    if (VALID_DOC_KINDS.has(kind) && content) {
      docProposals.push({ docKind: kind, content });
    }
  }

  const cleanBody = rawText.trim() || "(Empty response)";
  return { cleanBody, cardKind, rawCardJson, docProposals };
}

/**
 * Strict fail-closed turn success check: only `idle` with no error counts as success.
 * `timeout`, `permission`, and `error` outcomes are always treated as failures.
 */
function isTurnSuccessful(res: { status: string; error?: string | null }): boolean {
  return res.status === "idle" && !res.error;
}

function parseReviewerJsonFindings(rawText: string): {
  costAndTradeoffs: string[];
  findings: ReviewerFinding[];
} {
  const jsonMatch = rawText.match(/```json\s*\n([\s\S]*?)```/i) ?? rawText.match(/(\{[\s\S]*\})/);
  if (!jsonMatch?.[1]) {
    throw new Error("CROSS_CHECK_REVIEWER_OUTPUT_UNPARSEABLE");
  }

  let parsed: { costAndTradeoffs?: unknown; findings?: unknown };
  try {
    parsed = JSON.parse(jsonMatch[1]) as { costAndTradeoffs?: unknown; findings?: unknown };
  } catch {
    throw new Error("CROSS_CHECK_REVIEWER_OUTPUT_UNPARSEABLE");
  }
  // Fail closed: a missing findings array never degrades to an implicit "ready to freeze".
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.findings)) {
    throw new Error("CROSS_CHECK_REVIEWER_OUTPUT_INVALID");
  }

  const costAndTradeoffs = Array.isArray(parsed.costAndTradeoffs)
    ? parsed.costAndTradeoffs.map((x) => String(x)).filter(Boolean)
    : [];
  const findings: ReviewerFinding[] = [];
  for (const item of parsed.findings) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const sev = rec.severity;
    const action = rec.recommendedAction;
    findings.push({
      id: typeof rec.id === "string" && rec.id ? rec.id : `f_${randomUUID().slice(0, 6)}`,
      severity: sev === "blocker" || sev === "major" || sev === "minor" ? sev : "minor",
      summary: typeof rec.summary === "string" ? rec.summary : String(rec.summary ?? ""),
      impactTarget: typeof rec.impactTarget === "string" ? rec.impactTarget : "spec",
      recommendedAction:
        action === "fix_now" || action === "ask" || action === "defer" || action === "ship"
          ? action
          : "ask",
    });
  }
  return { costAndTradeoffs, findings };
}

export class StudioBotChatRuntime {
  private readonly studioDb: StudioDatabase;
  private readonly sessionsBaseDir: string;
  private readonly spawnChatAgent: NonNullable<BotChatRuntimeDeps["spawnChatAgent"]>;
  private readonly backgroundTasks = new Map<string, Promise<void>>();
  private readonly activeSessions = new Set<BotChatSessionHandle>();
  private closed = false;

  public constructor(options: {
    studioDb: StudioDatabase;
    sessionsBaseDir: string;
    deps?: BotChatRuntimeDeps;
  }) {
    this.studioDb = options.studioDb;
    this.sessionsBaseDir = resolve(options.sessionsBaseDir);
    mkdirSync(this.sessionsBaseDir, { recursive: true });
    this.spawnChatAgent = options.deps?.spawnChatAgent ?? defaultSpawnChatAgent;
  }

  private async spawnTracked(
    params: Parameters<NonNullable<BotChatRuntimeDeps["spawnChatAgent"]>>[0],
  ): Promise<BotChatSessionHandle> {
    const session = await this.spawnChatAgent(params);
    this.activeSessions.add(session);
    return session;
  }

  private async archiveTracked(session: BotChatSessionHandle): Promise<void> {
    if (!this.activeSessions.delete(session)) return;
    try {
      await session.archive();
    } catch {
      // Best-effort cleanup of ephemeral background session.
    }
  }

  /**
   * Reconciles orphaned `running` Bot chat turns after plugin reload/restart with per-Space fault isolation.
   */
  public recoverOnStartup(): {
    recoveredThreadIds: string[];
    recoveredDelegationIds: string[];
    failedSpaceIds: string[];
  } {
    const recoveredThreadIds: string[] = [];
    const recoveredDelegationIds: string[] = [];
    const failedSpaceIds: string[] = [];
    const spaces = listAuthorizedSpaces(this.studioDb);
    const now = new Date().toISOString();

    for (const space of spaces) {
      try {
        const runningRows = this.studioDb.db
          .prepare(
            `SELECT thread_id FROM bot_thread_sessions
             WHERE space_id = ? AND turn_status = 'running'`,
          )
          .all(space.id) as Array<{ thread_id: string }>;

        for (const row of runningRows) {
          if (this.backgroundTasks.has(`${space.id}:${row.thread_id}`)) continue;
          this.studioDb.db
            .prepare(
              `UPDATE bot_thread_sessions
               SET turn_status = 'failed', last_error = 'INTERRUPTED_BY_RESTART', updated_at = ?
               WHERE space_id = ? AND thread_id = ? AND turn_status = 'running'`,
            )
            .run(now, space.id, row.thread_id);
          recoveredThreadIds.push(row.thread_id);
        }

        const orphanDelegations = this.studioDb.db
          .prepare(
            `SELECT id FROM bot_delegations
             WHERE space_id = ? AND status IN ('queued', 'running')`,
          )
          .all(space.id) as Array<{ id: string }>;

        for (const row of orphanDelegations) {
          if (this.backgroundTasks.has(`del:${space.id}:${row.id}`)) continue;
          this.studioDb.db
            .prepare(
              `UPDATE bot_delegations
               SET status = 'failed',
                   receipt_summary = COALESCE(receipt_summary, 'INTERRUPTED_BY_RESTART'),
                   updated_at = ?
               WHERE space_id = ? AND id = ? AND status IN ('queued', 'running')`,
            )
            .run(now, space.id, row.id);
          recoveredDelegationIds.push(row.id);
        }
      } catch {
        failedSpaceIds.push(space.id);
      }
    }

    return { recoveredThreadIds, recoveredDelegationIds, failedSpaceIds };
  }

  public createThread(input: {
    spaceId: string;
    botId: string;
    projectId?: string | null;
    title: string;
    threadId?: string;
  }): BotThreadSessionSummary {
    assertSpaceOperational(this.studioDb, input.spaceId);
    assertSafeSpaceId(input.spaceId);
    const bot = getBotIdentity(this.studioDb, input.spaceId, input.botId);
    if (!bot) throw new Error(`BOT_NOT_IN_SPACE:${input.spaceId}:${input.botId}`);

    const threadId = input.threadId?.trim() || `th_${randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();

    return this.studioDb.transaction(() => {
      const thread = createBotThread(this.studioDb, {
        id: threadId,
        spaceId: input.spaceId,
        botId: input.botId,
        projectId: input.projectId ?? null,
        title: input.title,
        nowIso: now,
      });

      this.studioDb.db
        .prepare(
          `INSERT INTO bot_thread_sessions (
            thread_id, space_id, bot_id, paseo_agent_id, turn_status, last_error, updated_at
          ) VALUES (?, ?, ?, NULL, 'idle', NULL, ?)`,
        )
        .run(thread.id, input.spaceId, input.botId, now);

      return {
        threadId: thread.id,
        spaceId: thread.spaceId,
        botId: thread.botId,
        botName: bot.name,
        projectId: thread.projectId,
        title: thread.title,
        status: thread.status,
        turnStatus: "idle",
        lastError: null,
        paseoAgentId: null,
        messageCount: 0,
        updatedAt: thread.updatedAt,
      };
    });
  }

  public listThreads(params: {
    spaceId: string;
    botId?: string;
    projectId?: string;
  }): BotThreadSessionSummary[] {
    const rows = this.studioDb.db
      .prepare(
        `SELECT t.id AS thread_id, t.space_id, t.bot_id, b.name AS bot_name,
                t.project_id, t.title, t.status, t.updated_at,
                COALESCE(s.turn_status, 'idle') AS turn_status,
                s.last_error, s.paseo_agent_id,
                (SELECT COUNT(*) FROM bot_messages m WHERE m.space_id = t.space_id AND m.thread_id = t.id) AS msg_count
         FROM bot_threads t
         INNER JOIN bot_identities b ON b.space_id = t.space_id AND b.id = t.bot_id
         LEFT JOIN bot_thread_sessions s ON s.space_id = t.space_id AND s.thread_id = t.id
         WHERE t.space_id = ?
           AND (? IS NULL OR t.bot_id = ?)
           AND (? IS NULL OR t.project_id = ?)
         ORDER BY t.updated_at DESC`,
      )
      .all(
        params.spaceId,
        params.botId ?? null,
        params.botId ?? null,
        params.projectId ?? null,
        params.projectId ?? null,
      ) as Array<{
      thread_id: string;
      space_id: string;
      bot_id: string;
      bot_name: string;
      project_id: string | null;
      title: string;
      status: "active" | "handed_off" | "archived";
      updated_at: string;
      turn_status: "idle" | "running" | "failed";
      last_error: string | null;
      paseo_agent_id: string | null;
      msg_count: number;
    }>;

    return rows.map((row) => ({
      threadId: row.thread_id,
      spaceId: row.space_id,
      botId: row.bot_id,
      botName: row.bot_name,
      projectId: row.project_id,
      title: row.title,
      status: row.status,
      turnStatus: row.turn_status,
      lastError: row.last_error,
      paseoAgentId: row.paseo_agent_id,
      messageCount: Number(row.msg_count ?? 0),
      updatedAt: row.updated_at,
    }));
  }

  public readThreadState(params: {
    spaceId: string;
    threadId: string;
  }): {
    thread: BotThreadSessionSummary | null;
    messages: BotMessageView[];
  } {
    const threadRow = this.studioDb.db
      .prepare(
        `SELECT t.id AS thread_id, t.space_id, t.bot_id, b.name AS bot_name,
                t.project_id, t.title, t.status, t.updated_at,
                COALESCE(s.turn_status, 'idle') AS turn_status,
                s.last_error, s.paseo_agent_id,
                (SELECT COUNT(*) FROM bot_messages m WHERE m.space_id = t.space_id AND m.thread_id = t.id) AS msg_count
         FROM bot_threads t
         INNER JOIN bot_identities b ON b.space_id = t.space_id AND b.id = t.bot_id
         LEFT JOIN bot_thread_sessions s ON s.space_id = t.space_id AND s.thread_id = t.id
         WHERE t.space_id = ? AND t.id = ?`,
      )
      .get(params.spaceId, params.threadId) as
      | {
          thread_id: string;
          space_id: string;
          bot_id: string;
          bot_name: string;
          project_id: string | null;
          title: string;
          status: "active" | "handed_off" | "archived";
          updated_at: string;
          turn_status: "idle" | "running" | "failed";
          last_error: string | null;
          paseo_agent_id: string | null;
          msg_count: number;
        }
      | undefined;

    if (!threadRow) {
      return { thread: null, messages: [] };
    }

    const msgRows = this.studioDb.db
      .prepare(
        `SELECT id, thread_id, sender_kind, sender_id, body, card_json, created_at
         FROM bot_messages
         WHERE space_id = ? AND thread_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(params.spaceId, params.threadId) as Array<{
      id: string;
      thread_id: string;
      sender_kind: "human" | "bot" | "system";
      sender_id: string;
      body: string;
      card_json: string | null;
      created_at: string;
    }>;

    return {
      thread: {
        threadId: threadRow.thread_id,
        spaceId: threadRow.space_id,
        botId: threadRow.bot_id,
        botName: threadRow.bot_name,
        projectId: threadRow.project_id,
        title: threadRow.title,
        status: threadRow.status,
        turnStatus: threadRow.turn_status,
        lastError: threadRow.last_error,
        paseoAgentId: threadRow.paseo_agent_id,
        messageCount: Number(threadRow.msg_count ?? 0),
        updatedAt: threadRow.updated_at,
      },
      messages: msgRows.map((m) => ({
        id: m.id,
        threadId: m.thread_id,
        senderKind: m.sender_kind,
        senderId: m.sender_id,
        body: m.body,
        cardJson: m.card_json,
        createdAt: m.created_at,
      })),
    };
  }

  public handoffThread(input: {
    spaceId: string;
    projectId: string;
    botId: string;
    newTitle: string;
    readonlyContextSummary: string;
    authVersionBound?: number;
  }): BotThreadSessionSummary {
    assertSpaceOperational(this.studioDb, input.spaceId);
    const runningOld = this.studioDb.db
      .prepare(
        `SELECT s.thread_id FROM bot_thread_sessions s
         INNER JOIN bot_threads t ON t.space_id = s.space_id AND t.id = s.thread_id
         WHERE s.space_id = ? AND t.project_id = ? AND t.bot_id = ?
           AND t.status = 'active' AND s.turn_status = 'running'
         LIMIT 1`,
      )
      .get(input.spaceId, input.projectId, input.botId) as { thread_id: string } | undefined;
    if (runningOld) {
      throw new Error(`HANDOFF_BLOCKED_BY_RUNNING_TURN:${runningOld.thread_id}`);
    }
    return this.studioDb.transaction(() => {
      const created = this.createThread({
        spaceId: input.spaceId,
        botId: input.botId,
        projectId: input.projectId,
        title: input.newTitle,
      });
      const now = new Date().toISOString();
      // Mark all earlier active threads for this (space, project, bot) as handed_off.
      this.studioDb.db
        .prepare(
          `UPDATE bot_threads
           SET status = 'handed_off', updated_at = ?
           WHERE space_id = ? AND project_id = ? AND bot_id = ? AND id != ? AND status = 'active'`,
        )
        .run(now, input.spaceId, input.projectId, input.botId, created.threadId);

      handoffProjectThread(this.studioDb, {
        id: `hoff_${randomUUID().slice(0, 10)}`,
        spaceId: input.spaceId,
        projectId: input.projectId,
        botId: input.botId,
        newThreadId: created.threadId,
        readonlyContextSummary: input.readonlyContextSummary,
        authVersionBound: input.authVersionBound ?? 1,
        nowIso: now,
      });
      appendBotMessage(this.studioDb, {
        id: `msg_${randomUUID().slice(0, 10)}`,
        spaceId: input.spaceId,
        threadId: created.threadId,
        senderKind: "system",
        senderId: "studio",
        body: `Handed off readonly context:\n${input.readonlyContextSummary}`,
        nowIso: now,
      });
      return this.readThreadState({ spaceId: input.spaceId, threadId: created.threadId }).thread!;
    });
  }

  public async waitForThreadIdle(spaceId: string, threadId: string): Promise<void> {
    const task = this.backgroundTasks.get(`${spaceId}:${threadId}`);
    if (task) {
      await task;
    }
  }

  /**
   * Appends a human message and dispatches an isolated background Paseo Agent turn for the Bot.
   * Returns immediately so Paseo's 30s RPC timeout is never exceeded.
   */
  public async sendMessage(
    paseo: PaseoApi,
    input: {
      spaceId: string;
      threadId: string;
      senderId: string;
      body: string;
      timeoutMs?: number;
    },
  ): Promise<{
    userMessageId: string;
    turnStatus: "running";
    paseoAgentId: string;
  }> {
    assertSpaceOperational(this.studioDb, input.spaceId);
    assertSafeSpaceId(input.spaceId);

    const trimmedBody = input.body.trim();
    if (!trimmedBody) {
      throw new Error("EMPTY_CHAT_MESSAGE");
    }

    const threadRow = this.studioDb.db
      .prepare(
        `SELECT id, bot_id, project_id, title, status
         FROM bot_threads
         WHERE space_id = ? AND id = ?`,
      )
      .get(input.spaceId, input.threadId) as
      | {
          id: string;
          bot_id: string;
          project_id: string | null;
          title: string;
          status: "active" | "handed_off" | "archived";
        }
      | undefined;

    if (!threadRow) {
      throw new Error(`THREAD_NOT_IN_SPACE:${input.spaceId}:${input.threadId}`);
    }
    if (threadRow.status !== "active") {
      throw new Error(`THREAD_NOT_ACTIVE:${threadRow.status}`);
    }

    const bot = getBotIdentity(this.studioDb, input.spaceId, threadRow.bot_id);
    if (!bot) {
      throw new Error(`BOT_NOT_IN_SPACE:${input.spaceId}:${threadRow.bot_id}`);
    }
    if (threadRow.project_id && !isBotAllowedForProject(bot, threadRow.project_id)) {
      throw new Error(`BOT_PROJECT_SCOPE_DENIED:${bot.id}:${threadRow.project_id}`);
    }

    const now = new Date().toISOString();
    const userMessageId = `msg_${randomUUID().slice(0, 10)}`;

    // Atomically claim the thread turn slot so concurrent double-sends are rejected cleanly.
    this.studioDb.transaction(() => {
      const existingSession = this.studioDb.db
        .prepare(
          "SELECT turn_status FROM bot_thread_sessions WHERE space_id = ? AND thread_id = ?",
        )
        .get(input.spaceId, input.threadId) as { turn_status: string } | undefined;

      if (existingSession?.turn_status === "running") {
        throw new Error("BOT_TURN_ALREADY_RUNNING");
      }

      if (!existingSession) {
        this.studioDb.db
          .prepare(
            `INSERT INTO bot_thread_sessions (
              thread_id, space_id, bot_id, paseo_agent_id, turn_status, last_error, updated_at
            ) VALUES (?, ?, ?, NULL, 'running', NULL, ?)`,
          )
          .run(input.threadId, input.spaceId, bot.id, now);
      } else {
        const res = this.studioDb.db
          .prepare(
            `UPDATE bot_thread_sessions
             SET turn_status = 'running', last_error = NULL, updated_at = ?
             WHERE space_id = ? AND thread_id = ? AND turn_status != 'running'`,
          )
          .run(now, input.spaceId, input.threadId);
        if (Number(res.changes) !== 1) {
          throw new Error("BOT_TURN_ALREADY_RUNNING");
        }
      }

      appendBotMessage(this.studioDb, {
        id: userMessageId,
        spaceId: input.spaceId,
        threadId: input.threadId,
        senderKind: "human",
        senderId: input.senderId,
        body: trimmedBody,
        nowIso: now,
      });

      this.studioDb.db
        .prepare("UPDATE bot_threads SET updated_at = ? WHERE space_id = ? AND id = ?")
        .run(now, input.spaceId, input.threadId);
    });

    const taskKey = `${input.spaceId}:${input.threadId}`;
    let session: BotChatSessionHandle | null = null;
    // Every step after claiming the `running` slot is guarded so failures always release the thread.
    try {
      if (this.closed) {
        throw new Error("BOT_RUNTIME_CLOSED");
      }
      const spaceSessionDir = resolvePathWithinRoot(this.sessionsBaseDir, input.spaceId);
      mkdirSync(spaceSessionDir, { recursive: true });

      const roleSummary =
        findRoleTemplate(bot.roleTemplateId)?.description ??
        `${bot.kind} bot (${bot.roleTemplateId}, readOnly=${bot.toolPolicy.readOnly})`;

      const prompt = this.buildIsolatedBotPrompt({
        spaceId: input.spaceId,
        threadId: input.threadId,
        projectId: threadRow.project_id,
        botName: bot.name,
        botId: bot.id,
        systemPrompt: roleSummary,
        latestUserMessage: trimmedBody,
      });

      session = await this.spawnTracked({
        paseo,
        cwd: spaceSessionDir,
        provider: `${bot.provider}/${bot.model}`,
        thinkingOptionId: bot.thinkingOptionId,
        title: `Bot｜${bot.name} · ${threadRow.title}`,
        prompt,
        labels: {
          "studio.spaceId": input.spaceId,
          "studio.botId": bot.id,
          "studio.threadId": input.threadId,
        },
        metadata: {
          "paseo-studio.spaceId": input.spaceId,
          "paseo-studio.botId": bot.id,
          "paseo-studio.threadId": input.threadId,
          ...(threadRow.project_id ? { "paseo-studio.projectId": threadRow.project_id } : {}),
        },
      });

      if (this.closed) {
        throw new Error("BOT_RUNTIME_CLOSED");
      }

      this.studioDb.db
        .prepare(
          `UPDATE bot_thread_sessions
           SET paseo_agent_id = ?, updated_at = ?
           WHERE space_id = ? AND thread_id = ?`,
        )
        .run(session.agentId, new Date().toISOString(), input.spaceId, input.threadId);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      try {
        this.studioDb.db
          .prepare(
            `UPDATE bot_thread_sessions
             SET turn_status = 'failed', last_error = ?, updated_at = ?
             WHERE space_id = ? AND thread_id = ?`,
          )
          .run(errMsg, new Date().toISOString(), input.spaceId, input.threadId);
      } catch {
        // Preserve the original error.
      }
      if (session) {
        await this.archiveTracked(session);
      }
      throw error;
    }

    const activeSession = session;
    const bgTask = this.completeTurnInBackground({
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: bot.id,
      projectId: threadRow.project_id,
      session: activeSession,
      timeoutMs: input.timeoutMs ?? 180_000,
    }).finally(() => {
      this.backgroundTasks.delete(taskKey);
    });
    this.backgroundTasks.set(taskKey, bgTask);

    return {
      userMessageId,
      turnStatus: "running",
      paseoAgentId: activeSession.agentId,
    };
  }

  private buildIsolatedBotPrompt(params: {
    spaceId: string;
    threadId: string;
    projectId: string | null;
    botId: string;
    botName: string;
    systemPrompt: string;
    latestUserMessage: string;
  }): string {
    const memories = searchBotMemories(this.studioDb, {
      spaceId: params.spaceId,
      botId: params.botId,
      query: "",
      limit: 8,
    });

    const recentMessages = this.studioDb.db
      .prepare(
        `SELECT sender_kind, sender_id, body
         FROM bot_messages
         WHERE space_id = ? AND thread_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 12`,
      )
      .all(params.spaceId, params.threadId) as Array<{
      sender_kind: string;
      sender_id: string;
      body: string;
    }>;
    recentMessages.reverse();

    const sections: string[] = [
      `You are "${params.botName}", a self-hosted Paseo Studio Bot operating strictly inside Space "${params.spaceId}".`,
      `Standing Instructions: ${params.systemPrompt}`,
    ];

    if (memories.length > 0) {
      sections.push(
        "## Space-Scoped Long-Term Memories",
        ...memories.map((m) => `- [${m.topic}] ${m.content}`),
      );
    }

    if (params.projectId) {
      const projectRow = this.studioDb.db
        .prepare(
          `SELECT title, phase, latest_revision_id, execution_baseline_revision_id
           FROM projects WHERE space_id = ? AND id = ?`,
        )
        .get(params.spaceId, params.projectId) as
        | {
            title: string;
            phase: string;
            latest_revision_id: string | null;
            execution_baseline_revision_id: string | null;
          }
        | undefined;

      const handoff = getProjectHandoff(this.studioDb, {
        spaceId: params.spaceId,
        projectId: params.projectId,
        botId: params.botId,
      });

      const docs = listLatestProjectDocuments(this.studioDb, {
        spaceId: params.spaceId,
        projectId: params.projectId,
      });

      sections.push(
        "## Plan & Design Project Context",
        projectRow
          ? `Project: ${projectRow.title} (phase=${projectRow.phase}, latestRev=${projectRow.latest_revision_id ?? "unfrozen"}, baseline=${projectRow.execution_baseline_revision_id ?? "unfrozen"})`
          : `Project ID: ${params.projectId}`,
      );
      if (handoff?.readonlyContextSummary) {
        sections.push(`Readonly Handoff Summary: ${handoff.readonlyContextSummary}`);
      }
      if (docs.length > 0) {
        sections.push(
          "### Current Project Documents",
          ...docs.map((d) => `#### ${d.kind} v${d.version} (${d.status})\n${d.content.slice(0, 2000)}`),
        );
      }
      sections.push(
        "### Co-Creation Protocol",
        "- This is a 100% human-in-the-loop Plan & Design discussion. Never claim to mutate frozen revisions directly.",
        "- If you propose a new or updated document section, wrap it in a fenced block ```studio-doc:<kind> ... ``` where <kind> is one of overview, architecture, adr, lint_contract, or acceptance. Studio will queue it as a human-reviewable draft proposal.",
      );
    }

    if (recentMessages.length > 0) {
      sections.push(
        "## Conversation Transcript",
        ...recentMessages.map((m) => `[${m.sender_kind}:${m.sender_id}] ${m.body}`),
      );
    }

    sections.push(
      "## Respond Concisely",
      `Address the latest user message directly: ${params.latestUserMessage}`,
    );

    return sections.join("\n\n");
  }

  private async completeTurnInBackground(params: {
    spaceId: string;
    threadId: string;
    botId: string;
    projectId: string | null;
    session: BotChatSessionHandle;
    timeoutMs: number;
  }): Promise<void> {
    try {
      const waitRes = await params.session.waitForFinish(params.timeoutMs);
      if (this.closed) return;

      // Re-verify Space operational status after async wait (fail-closed if paused mid-turn).
      assertSpaceOperational(this.studioDb, params.spaceId);

      if (!isTurnSuccessful(waitRes)) {
        throw new Error(`BOT_TURN_FAILED:${waitRes.error ?? waitRes.status}`);
      }

      const rawReply = (waitRes.lastMessage ?? "").trim();
      if (!rawReply) {
        throw new Error("BOT_EMPTY_RESPONSE");
      }
      const parsed = parseBotReplyDirectives(rawReply);
      const now = new Date().toISOString();

      this.studioDb.transaction(() => {
        const threadState = this.studioDb.db
          .prepare("SELECT status FROM bot_threads WHERE space_id = ? AND id = ?")
          .get(params.spaceId, params.threadId) as { status: string } | undefined;
        if (threadState?.status !== "active") {
          throw new Error(`THREAD_NOT_ACTIVE_AT_COMPLETION:${threadState?.status ?? "missing"}`);
        }

        appendBotMessage(this.studioDb, {
          id: `msg_${randomUUID().slice(0, 10)}`,
          spaceId: params.spaceId,
          threadId: params.threadId,
          senderKind: "bot",
          senderId: params.botId,
          body: parsed.cleanBody,
          cardKind: parsed.cardKind,
          rawCardJson: parsed.rawCardJson,
          nowIso: now,
        });

        if (params.projectId && parsed.docProposals.length > 0) {
          for (const prop of parsed.docProposals) {
            submitCoCreationDraftProposal(this.studioDb, {
              spaceId: params.spaceId,
              projectId: params.projectId,
              docKind: prop.docKind,
              sourceRef: `bot-thread:${params.threadId}`,
              proposedContent: prop.content,
            });
          }
        }

        this.studioDb.db
          .prepare(
            `UPDATE bot_thread_sessions
             SET turn_status = 'idle', last_error = NULL, updated_at = ?
             WHERE space_id = ? AND thread_id = ?`,
          )
          .run(now, params.spaceId, params.threadId);

        this.studioDb.db
          .prepare("UPDATE bot_threads SET updated_at = ? WHERE space_id = ? AND id = ?")
          .run(now, params.spaceId, params.threadId);
      });
    } catch (error) {
      if (this.closed) return;
      const errMsg = error instanceof Error ? error.message : String(error);
      const now = new Date().toISOString();
      try {
        this.studioDb.db
          .prepare(
            `UPDATE bot_thread_sessions
             SET turn_status = 'failed', last_error = ?, updated_at = ?
             WHERE space_id = ? AND thread_id = ?`,
          )
          .run(errMsg, now, params.spaceId, params.threadId);
      } catch {
        // Ignore secondary failure if Space was removed or DB closed.
      }
    } finally {
      await this.archiveTracked(params.session);
    }
  }

  /**
   * Executes a real intra-Space cross-Bot delegation asynchronously and records receipt back to SQLite
   * (and optionally posts a system receipt into the parent conversation thread).
   */
  public async executeDelegation(
    paseo: PaseoApi,
    input: {
      spaceId: string;
      fromBotId: string;
      toBotId: string;
      projectId?: string | null;
      parentThreadId?: string | null;
      title: string;
      instructions: string;
      requestId?: string;
      timeoutMs?: number;
    },
  ): Promise<{ delegationId: string; status: string }> {
    assertSpaceOperational(this.studioDb, input.spaceId);
    assertSafeSpaceId(input.spaceId);

    if (input.parentThreadId) {
      const parentThread = this.studioDb.db
        .prepare("SELECT id FROM bot_threads WHERE space_id = ? AND id = ?")
        .get(input.spaceId, input.parentThreadId) as { id: string } | undefined;
      if (!parentThread) {
        throw new Error(`PARENT_THREAD_NOT_IN_SPACE:${input.spaceId}:${input.parentThreadId}`);
      }
    }

    const reqId = input.requestId?.trim() || `delreq_${randomUUID().slice(0, 10)}`;
    const delegationId = `del_${randomUUID().slice(0, 10)}`;
    const dispatched = dispatchDelegation(this.studioDb, {
      id: delegationId,
      spaceId: input.spaceId,
      fromBotId: input.fromBotId,
      toBotId: input.toBotId,
      projectId: input.projectId ?? null,
      title: input.title,
      instructions: input.instructions,
      requestId: reqId,
    });

    if (dispatched.disposition === "deduplicated") {
      return {
        delegationId: dispatched.delegation.id,
        status: dispatched.delegation.status,
      };
    }

    const toBot = getBotIdentity(this.studioDb, input.spaceId, input.toBotId)!;
    let session: BotChatSessionHandle | null = null;
    try {
      if (this.closed) {
        throw new Error("BOT_RUNTIME_CLOSED");
      }
      const spaceSessionDir = resolvePathWithinRoot(this.sessionsBaseDir, input.spaceId);
      mkdirSync(spaceSessionDir, { recursive: true });

      updateDelegationStatus(this.studioDb, {
        spaceId: input.spaceId,
        delegationId: dispatched.delegation.id,
        status: "running",
      });

      const toRoleSummary =
        findRoleTemplate(toBot.roleTemplateId)?.description ??
        `${toBot.kind} bot (${toBot.roleTemplateId}, readOnly=${toBot.toolPolicy.readOnly})`;

      session = await this.spawnTracked({
        paseo,
        cwd: spaceSessionDir,
        provider: `${toBot.provider}/${toBot.model}`,
        thinkingOptionId: toBot.thinkingOptionId,
        title: `Delegation｜${toBot.name} · ${input.title}`,
        prompt: [
          `You are "${toBot.name}" handling an intra-Space delegation inside Space "${input.spaceId}".`,
          `Role Blueprint: ${toRoleSummary}`,
          `Task: ${input.title}`,
          `Instructions:\n${input.instructions}`,
          "Return a concise, evidence-backed receipt.",
        ].join("\n\n"),
        labels: {
          "studio.spaceId": input.spaceId,
          "studio.delegationId": dispatched.delegation.id,
        },
        metadata: {
          "paseo-studio.spaceId": input.spaceId,
          "paseo-studio.delegationId": dispatched.delegation.id,
        },
      });

      if (this.closed) {
        throw new Error("BOT_RUNTIME_CLOSED");
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      try {
        updateDelegationStatus(this.studioDb, {
          spaceId: input.spaceId,
          delegationId: dispatched.delegation.id,
          status: "failed",
          receiptSummary: errMsg,
        });
      } catch {
        // Preserve the original error.
      }
      if (session) {
        await this.archiveTracked(session);
      }
      throw error;
    }

    const activeSession = session;
    const taskKey = `del:${input.spaceId}:${dispatched.delegation.id}`;
    const bgTask = (async () => {
      try {
        const res = await activeSession.waitForFinish(input.timeoutMs ?? 180_000);
        if (this.closed) return;
        assertSpaceOperational(this.studioDb, input.spaceId);
        if (!isTurnSuccessful(res)) {
          throw new Error(`DELEGATION_TURN_FAILED:${res.error ?? res.status}`);
        }
        const receipt = (res.lastMessage ?? "").trim();
        if (!receipt) {
          throw new Error("DELEGATION_EMPTY_RECEIPT");
        }
        // Completion and receipt posting commit atomically so a posting failure never leaves a half state.
        this.studioDb.transaction(() => {
          updateDelegationStatus(this.studioDb, {
            spaceId: input.spaceId,
            delegationId: dispatched.delegation.id,
            status: "completed",
            receiptSummary: receipt.slice(0, 2000),
          });
          if (input.parentThreadId) {
            appendBotMessage(this.studioDb, {
              id: `msg_${randomUUID().slice(0, 10)}`,
              spaceId: input.spaceId,
              threadId: input.parentThreadId,
              senderKind: "system",
              senderId: toBot.id,
              body: `[Delegation Receipt · ${toBot.name} · ${input.title}]\n${receipt}`,
            });
          }
        });
      } catch (error) {
        if (this.closed) return;
        const errMsg = error instanceof Error ? error.message : String(error);
        try {
          updateDelegationStatus(this.studioDb, {
            spaceId: input.spaceId,
            delegationId: dispatched.delegation.id,
            status: "failed",
            receiptSummary: errMsg,
          });
        } catch {
          // Ignore secondary error if space paused.
        }
      } finally {
        this.backgroundTasks.delete(taskKey);
        await this.archiveTracked(activeSession);
      }
    })();
    this.backgroundTasks.set(taskKey, bgTask);

    return { delegationId: dispatched.delegation.id, status: "running" };
  }

  public async waitForDelegation(spaceId: string, delegationId: string): Promise<void> {
    const task = this.backgroundTasks.get(`del:${spaceId}:${delegationId}`);
    if (task) {
      await task;
    }
  }

  /**
   * Runs a real dual-agent read-only pre-freeze cross-check (M2-4) across two independent reviewer
   * models against the Project's current draft documents and persists a Four-Layer verdict.
   */
  public async runPreFreezeCrossCheck(
    paseo: PaseoApi,
    input: {
      spaceId: string;
      projectId: string;
      authorityUserId: string;
      targetOutcome: string;
      reviewerAProvider: string;
      reviewerBProvider: string;
      timeoutMs?: number;
    },
  ): Promise<PreFreezeCrossCheckResult> {
    assertSpaceOperational(this.studioDb, input.spaceId);
    assertSafeSpaceId(input.spaceId);

    const docs = listLatestProjectDocuments(this.studioDb, {
      spaceId: input.spaceId,
      projectId: input.projectId,
    });
    if (docs.length === 0) {
      throw new Error("NO_DOCUMENTS_FOR_CROSS_CHECK");
    }

    const spaceSessionDir = resolvePathWithinRoot(this.sessionsBaseDir, input.spaceId);
    mkdirSync(spaceSessionDir, { recursive: true });

    const docBundle = docs
      .map((d) => `### ${d.kind} v${d.version} (${d.status})\n${d.content}`)
      .join("\n\n");

    const buildReviewPrompt = (roleLabel: string) =>
      [
        `You are an independent read-only ${roleLabel} performing a pre-freeze cross-check.`,
        `Target Outcome: ${input.targetOutcome}`,
        "",
        "## Draft Project Documents",
        docBundle,
        "",
        'Respond ONLY with a fenced ```json block matching: {"costAndTradeoffs":["..."],"findings":[{"id":"F1","severity":"blocker"|"major"|"minor","summary":"...","impactTarget":"...","recommendedAction":"fix_now"|"ask"|"defer"|"ship"}]}. Return empty findings [] if ready to freeze.',
      ].join("\n");

    const runOne = async (role: string, provider: string): Promise<CrossCheckReviewerReport> => {
      const session = await this.spawnTracked({
        paseo,
        cwd: spaceSessionDir,
        provider,
        title: `CrossCheck｜${role} · ${input.projectId}`,
        prompt: buildReviewPrompt(role),
        labels: { "studio.spaceId": input.spaceId, "studio.role": role },
        metadata: { "paseo-studio.spaceId": input.spaceId, "paseo-studio.projectId": input.projectId },
      });
      try {
        const res = await session.waitForFinish(input.timeoutMs ?? 120_000);
        if (!isTurnSuccessful(res)) {
          throw new Error(`CROSS_CHECK_REVIEWER_FAILED:${role}:${res.error ?? res.status}`);
        }
        const parsed = parseReviewerJsonFindings(res.lastMessage ?? "");
        return {
          role,
          model: provider,
          costAndTradeoffs: parsed.costAndTradeoffs,
          findings: parsed.findings,
        };
      } finally {
        await this.archiveTracked(session);
      }
    };

    const [reviewerA, reviewerB] = await Promise.all([
      runOne("Architecture Reviewer", input.reviewerAProvider),
      runOne("Test & Edge-Case Reviewer", input.reviewerBProvider),
    ]);

    return recordPreFreezeCrossCheck(this.studioDb, {
      id: `xc_${randomUUID().slice(0, 10)}`,
      spaceId: input.spaceId,
      projectId: input.projectId,
      authorityUserId: input.authorityUserId,
      targetOutcome: input.targetOutcome,
      reviewerA,
      reviewerB,
    });
  }

  public close(): void {
    this.closed = true;
    this.backgroundTasks.clear();
    const pending = Array.from(this.activeSessions);
    this.activeSessions.clear();
    for (const session of pending) {
      void session.archive().catch(() => undefined);
    }
  }
}
