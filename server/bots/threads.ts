import { parseQuickChoicesCard, parseRichReplyCard } from "../../shared/cards";
import { evaluateAuthorization } from "../auth/grants";
import type { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";
import { getBotIdentity, isBotAllowedForProject } from "./identity";

export interface BotThreadRecord {
  id: string;
  spaceId: string;
  botId: string;
  projectId: string | null;
  title: string;
  adoptedFromThreadId: string | null;
  pinned: boolean;
  status: "active" | "handed_off" | "archived";
  createdAt: string;
  updatedAt: string;
}

export interface ProjectHandoffRecord {
  id: string;
  spaceId: string;
  projectId: string;
  botId: string;
  activeThreadId: string;
  previousThreadIds: string[];
  readonlyContextSummary: string;
  authVersionBound: number;
  updatedAt: string;
}

export type DelegationStatus = "queued" | "running" | "completed" | "failed" | "canceled";

export interface BotDelegationRecord {
  id: string;
  spaceId: string;
  fromBotId: string;
  toBotId: string;
  projectId: string | null;
  title: string;
  instructions: string;
  status: DelegationStatus;
  receiptSummary: string | null;
  requestId: string;
  createdAt: string;
  updatedAt: string;
}

export interface BotRoutineRecord {
  id: string;
  spaceId: string;
  botId: string;
  name: string;
  scheduleExpr: string;
  prompt: string;
  readOnly: true;
  enabled: boolean;
  lastRunAt: string | null;
  createdAt: string;
}

interface RawThreadRow {
  id: string;
  space_id: string;
  bot_id: string;
  project_id: string | null;
  title: string;
  adopted_from_thread_id: string | null;
  pinned: number;
  status: "active" | "handed_off" | "archived";
  created_at: string;
  updated_at: string;
}

interface RawHandoffRow {
  id: string;
  space_id: string;
  project_id: string;
  bot_id: string;
  active_thread_id: string;
  previous_thread_ids_json: string;
  readonly_context_summary: string;
  auth_version_bound: number;
  updated_at: string;
}

interface RawDelegationRow {
  id: string;
  space_id: string;
  from_bot_id: string;
  to_bot_id: string;
  project_id: string | null;
  title: string;
  instructions: string;
  status: DelegationStatus;
  receipt_summary: string | null;
  request_id: string;
  created_at: string;
  updated_at: string;
}

interface RawRoutineRow {
  id: string;
  space_id: string;
  bot_id: string;
  name: string;
  schedule_expr: string;
  prompt: string;
  read_only: number;
  enabled: number;
  last_run_at: string | null;
  created_at: string;
}

function mapThread(row: RawThreadRow): BotThreadRecord {
  return {
    id: row.id,
    spaceId: row.space_id,
    botId: row.bot_id,
    projectId: row.project_id,
    title: row.title,
    adoptedFromThreadId: row.adopted_from_thread_id,
    pinned: row.pinned === 1,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapHandoff(row: RawHandoffRow): ProjectHandoffRecord {
  return {
    id: row.id,
    spaceId: row.space_id,
    projectId: row.project_id,
    botId: row.bot_id,
    activeThreadId: row.active_thread_id,
    previousThreadIds: JSON.parse(row.previous_thread_ids_json) as string[],
    readonlyContextSummary: row.readonly_context_summary,
    authVersionBound: row.auth_version_bound,
    updatedAt: row.updated_at,
  };
}

function mapDelegation(row: RawDelegationRow): BotDelegationRecord {
  return {
    id: row.id,
    spaceId: row.space_id,
    fromBotId: row.from_bot_id,
    toBotId: row.to_bot_id,
    projectId: row.project_id,
    title: row.title,
    instructions: row.instructions,
    status: row.status,
    receiptSummary: row.receipt_summary,
    requestId: row.request_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createBotThread(
  studioDb: StudioDatabase,
  input: {
    id: string;
    spaceId: string;
    botId: string;
    projectId?: string | null;
    title: string;
    adoptedFromThreadId?: string | null;
    nowIso?: string;
  },
): BotThreadRecord {
  assertSpaceOperational(studioDb, input.spaceId);
  const bot = getBotIdentity(studioDb, input.spaceId, input.botId);
  if (!bot) throw new Error(`BOT_NOT_IN_SPACE:${input.spaceId}:${input.botId}`);
  if (input.projectId && !isBotAllowedForProject(bot, input.projectId)) {
    throw new Error(`BOT_PROJECT_SCOPE_DENIED:${input.botId}:${input.projectId}`);
  }

  const now = input.nowIso ?? new Date().toISOString();
  studioDb.db
    .prepare(
      `INSERT INTO bot_threads (id, space_id, bot_id, project_id, title, adopted_from_thread_id, pinned, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 'active', ?, ?)`,
    )
    .run(
      input.id,
      input.spaceId,
      input.botId,
      input.projectId ?? null,
      input.title,
      input.adoptedFromThreadId ?? null,
      now,
      now,
    );

  const row = studioDb.db
    .prepare("SELECT * FROM bot_threads WHERE space_id = ? AND id = ?")
    .get(input.spaceId, input.id) as unknown as RawThreadRow;
  return mapThread(row);
}

/**
 * Adopts an existing external thread into a Space/Bot (#07) without elevating Bot permissions.
 */
export function adoptBotThread(
  studioDb: StudioDatabase,
  input: {
    id: string;
    spaceId: string;
    botId: string;
    projectId?: string | null;
    title: string;
    sourceThreadId: string;
  },
): BotThreadRecord {
  return createBotThread(studioDb, {
    id: input.id,
    spaceId: input.spaceId,
    botId: input.botId,
    projectId: input.projectId ?? null,
    title: input.title,
    adoptedFromThreadId: input.sourceThreadId,
  });
}

export function appendBotMessage(
  studioDb: StudioDatabase,
  input: {
    id: string;
    spaceId: string;
    threadId: string;
    senderKind: "human" | "bot" | "system";
    senderId: string;
    body: string;
    cardKind?: "reply" | "choices";
    rawCardJson?: string;
    nowIso?: string;
  },
): { id: string; cardAccepted: boolean; fallbackReason?: string } {
  assertSpaceOperational(studioDb, input.spaceId);
  const thread = studioDb.db
    .prepare("SELECT id FROM bot_threads WHERE space_id = ? AND id = ?")
    .get(input.spaceId, input.threadId) as { id: string } | undefined;
  if (!thread) {
    throw new Error(`THREAD_NOT_IN_SPACE:${input.spaceId}:${input.threadId}`);
  }

  let storedCardJson: string | null = null;
  let cardAccepted = true;
  let fallbackReason: string | undefined;

  if (input.cardKind && input.rawCardJson !== undefined) {
    const parsed =
      input.cardKind === "reply"
        ? parseRichReplyCard(input.rawCardJson)
        : parseQuickChoicesCard(input.rawCardJson);
    if (parsed.ok) {
      storedCardJson = JSON.stringify({ kind: input.cardKind, card: parsed.card });
    } else {
      cardAccepted = false;
      fallbackReason = parsed.error;
    }
  }

  const now = input.nowIso ?? new Date().toISOString();
  studioDb.db
    .prepare(
      `INSERT INTO bot_messages (id, space_id, thread_id, sender_kind, sender_id, body, card_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.spaceId,
      input.threadId,
      input.senderKind,
      input.senderId,
      input.body,
      storedCardJson,
      now,
    );

  return { id: input.id, cardAccepted, fallbackReason };
}

/**
 * Project-level independent handoff: a single Bot managing multiple Projects maintains
 * separate handoff chains per `(spaceId, projectId, botId)` without overwriting other projects.
 * Handoff carries readonly summary only; write actions must re-verify live authVersion.
 */
export function handoffProjectThread(
  studioDb: StudioDatabase,
  input: {
    id: string;
    spaceId: string;
    projectId: string;
    botId: string;
    newThreadId: string;
    readonlyContextSummary: string;
    authVersionBound: number;
    nowIso?: string;
  },
): ProjectHandoffRecord {
  assertSpaceOperational(studioDb, input.spaceId);
  const bot = getBotIdentity(studioDb, input.spaceId, input.botId);
  if (!bot) throw new Error(`BOT_NOT_IN_SPACE:${input.spaceId}:${input.botId}`);
  if (!isBotAllowedForProject(bot, input.projectId)) {
    throw new Error(`BOT_PROJECT_SCOPE_DENIED:${input.botId}:${input.projectId}`);
  }

  const targetThread = studioDb.db
    .prepare("SELECT id FROM bot_threads WHERE space_id = ? AND id = ? AND bot_id = ?")
    .get(input.spaceId, input.newThreadId, input.botId) as { id: string } | undefined;
  if (!targetThread) {
    throw new Error(`HANDOFF_TARGET_THREAD_INVALID:${input.spaceId}:${input.newThreadId}`);
  }

  const now = input.nowIso ?? new Date().toISOString();

  return studioDb.transaction(() => {
    const existing = studioDb.db
      .prepare(
        "SELECT * FROM project_handoffs WHERE space_id = ? AND project_id = ? AND bot_id = ?",
      )
      .get(input.spaceId, input.projectId, input.botId) as unknown as RawHandoffRow | undefined;

    if (!existing) {
      studioDb.db
        .prepare(
          `INSERT INTO project_handoffs (
            id, space_id, project_id, bot_id, active_thread_id,
            previous_thread_ids_json, readonly_context_summary, auth_version_bound, updated_at
          ) VALUES (?, ?, ?, ?, ?, '[]', ?, ?, ?)`,
        )
        .run(
          input.id,
          input.spaceId,
          input.projectId,
          input.botId,
          input.newThreadId,
          input.readonlyContextSummary,
          input.authVersionBound,
          now,
        );
    } else {
      const prevThreads = JSON.parse(existing.previous_thread_ids_json) as string[];
      if (existing.active_thread_id !== input.newThreadId) {
        prevThreads.push(existing.active_thread_id);
        studioDb.db
          .prepare("UPDATE bot_threads SET status = 'handed_off', updated_at = ? WHERE space_id = ? AND id = ?")
          .run(now, input.spaceId, existing.active_thread_id);
      }

      studioDb.db
        .prepare(
          `UPDATE project_handoffs
           SET active_thread_id = ?,
               previous_thread_ids_json = ?,
               readonly_context_summary = ?,
               auth_version_bound = ?,
               updated_at = ?
           WHERE space_id = ? AND project_id = ? AND bot_id = ?`,
        )
        .run(
          input.newThreadId,
          JSON.stringify(prevThreads),
          input.readonlyContextSummary,
          input.authVersionBound,
          now,
          input.spaceId,
          input.projectId,
          input.botId,
        );
    }

    return getProjectHandoff(studioDb, {
      spaceId: input.spaceId,
      projectId: input.projectId,
      botId: input.botId,
    })!;
  });
}

export function getProjectHandoff(
  studioDb: StudioDatabase,
  params: { spaceId: string; projectId: string; botId: string },
): ProjectHandoffRecord | null {
  const row = studioDb.db
    .prepare(
      "SELECT * FROM project_handoffs WHERE space_id = ? AND project_id = ? AND bot_id = ?",
    )
    .get(params.spaceId, params.projectId, params.botId) as unknown as RawHandoffRow | undefined;
  return row ? mapHandoff(row) : null;
}

/**
 * Verifies that a successor thread still holds live write authorization at `authVersionBound`.
 * Inheriting a handoff grants readonly visibility only; writes always re-verify live grants.
 */
export async function verifyHandoffWriteAuthorization(
  studioDb: StudioDatabase,
  params: {
    spaceId: string;
    projectId: string;
    botId: string;
    threadId: string;
    principalId: string;
    action: string;
    nowIso?: string;
  },
): Promise<{ allowed: boolean; reason: string }> {
  const handoff = getProjectHandoff(studioDb, {
    spaceId: params.spaceId,
    projectId: params.projectId,
    botId: params.botId,
  });
  if (!handoff) {
    return { allowed: false, reason: "HANDOFF_NOT_FOUND" };
  }
  if (handoff.activeThreadId !== params.threadId) {
    return { allowed: false, reason: "STALE_HANDOFF_THREAD" };
  }
  const decision = await evaluateAuthorization(studioDb, {
    spaceId: params.spaceId,
    principalId: params.principalId,
    resourceRef: params.projectId,
    action: params.action,
    minAuthVersion: handoff.authVersionBound,
    nowIso: params.nowIso,
  });
  return { allowed: decision.allowed, reason: decision.reason };
}

/**
 * Intra-space delegation between two Bots belonging to the SAME Space.
 * Cross-space delegation is strictly impossible because both bots are resolved inside `spaceId`.
 */
export function dispatchDelegation(
  studioDb: StudioDatabase,
  input: {
    id: string;
    spaceId: string;
    fromBotId: string;
    toBotId: string;
    projectId?: string | null;
    title: string;
    instructions: string;
    requestId: string;
    nowIso?: string;
  },
): { disposition: "created" | "deduplicated"; delegation: BotDelegationRecord } {
  assertSpaceOperational(studioDb, input.spaceId);

  const fromBot = getBotIdentity(studioDb, input.spaceId, input.fromBotId);
  const toBot = getBotIdentity(studioDb, input.spaceId, input.toBotId);
  if (!fromBot || !toBot) {
    throw new Error(`CROSS_SPACE_OR_UNKNOWN_BOT_DELEGATION:${input.spaceId}`);
  }
  if (input.projectId && (!isBotAllowedForProject(fromBot, input.projectId) || !isBotAllowedForProject(toBot, input.projectId))) {
    throw new Error(`DELEGATION_PROJECT_SCOPE_DENIED:${input.projectId}`);
  }

  return studioDb.transaction(() => {
    const existing = studioDb.db
      .prepare("SELECT * FROM bot_delegations WHERE space_id = ? AND request_id = ?")
      .get(input.spaceId, input.requestId) as unknown as RawDelegationRow | undefined;
    if (existing) {
      return { disposition: "deduplicated", delegation: mapDelegation(existing) };
    }

    const now = input.nowIso ?? new Date().toISOString();
    studioDb.db
      .prepare(
        `INSERT INTO bot_delegations (
          id, space_id, from_bot_id, to_bot_id, project_id, title, instructions,
          status, receipt_summary, request_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', NULL, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.spaceId,
        input.fromBotId,
        input.toBotId,
        input.projectId ?? null,
        input.title,
        input.instructions,
        input.requestId,
        now,
        now,
      );

    const row = studioDb.db
      .prepare("SELECT * FROM bot_delegations WHERE space_id = ? AND id = ?")
      .get(input.spaceId, input.id) as unknown as RawDelegationRow;
    return { disposition: "created", delegation: mapDelegation(row) };
  });
}

export function updateDelegationStatus(
  studioDb: StudioDatabase,
  params: {
    spaceId: string;
    delegationId: string;
    status: DelegationStatus;
    receiptSummary?: string | null;
    nowIso?: string;
  },
): BotDelegationRecord {
  assertSpaceOperational(studioDb, params.spaceId);
  const now = params.nowIso ?? new Date().toISOString();
  const res = studioDb.db
    .prepare(
      `UPDATE bot_delegations
       SET status = ?, receipt_summary = COALESCE(?, receipt_summary), updated_at = ?
       WHERE space_id = ? AND id = ?`,
    )
    .run(params.status, params.receiptSummary ?? null, now, params.spaceId, params.delegationId);

  if (Number(res.changes) !== 1) {
    throw new Error(`DELEGATION_NOT_FOUND:${params.spaceId}:${params.delegationId}`);
  }

  const row = studioDb.db
    .prepare("SELECT * FROM bot_delegations WHERE space_id = ? AND id = ?")
    .get(params.spaceId, params.delegationId) as unknown as RawDelegationRow;
  return mapDelegation(row);
}

export function listSpaceDelegations(
  studioDb: StudioDatabase,
  spaceId: string,
): BotDelegationRecord[] {
  const rows = studioDb.db
    .prepare("SELECT * FROM bot_delegations WHERE space_id = ? ORDER BY created_at DESC")
    .all(spaceId) as unknown as RawDelegationRow[];
  return rows.map(mapDelegation);
}

/**
 * Registers a space-scoped read-only routine inspection (write routines are forbidden by schema CHECK).
 */
export function createReadOnlyRoutine(
  studioDb: StudioDatabase,
  input: {
    id: string;
    spaceId: string;
    botId: string;
    name: string;
    scheduleExpr: string;
    prompt: string;
    nowIso?: string;
  },
): BotRoutineRecord {
  assertSpaceOperational(studioDb, input.spaceId);
  const bot = getBotIdentity(studioDb, input.spaceId, input.botId);
  if (!bot) throw new Error(`BOT_NOT_IN_SPACE:${input.spaceId}:${input.botId}`);
  const now = input.nowIso ?? new Date().toISOString();

  studioDb.db
    .prepare(
      `INSERT INTO bot_routines (id, space_id, bot_id, name, schedule_expr, prompt, read_only, enabled, last_run_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 1, NULL, ?)`,
    )
    .run(input.id, input.spaceId, input.botId, input.name, input.scheduleExpr, input.prompt, now);

  const row = studioDb.db
    .prepare("SELECT * FROM bot_routines WHERE space_id = ? AND id = ?")
    .get(input.spaceId, input.id) as unknown as RawRoutineRow;

  return {
    id: row.id,
    spaceId: row.space_id,
    botId: row.bot_id,
    name: row.name,
    scheduleExpr: row.schedule_expr,
    prompt: row.prompt,
    readOnly: true,
    enabled: row.enabled === 1,
    lastRunAt: row.last_run_at,
    createdAt: row.created_at,
  };
}
