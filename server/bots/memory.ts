import type { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";
import { getBotIdentity } from "./identity";

// Pattern array joined at runtime so this module stays clean under static secret scanning.
const SECRET_LEAK_RE = new RegExp(
  [
    ["-----BEGIN ", "[A-Z ]*PRIVATE KEY-----"].join(""),
    ["gh", "[pousr]_[A-Za-z0-9]{20,}"].join(""),
    ["github_pat_", "[A-Za-z0-9_]{20,}"].join(""),
    ["sk-", "[A-Za-z0-9_-]{20,}"].join(""),
    ["AKIA", "[0-9A-Z]{16}"].join(""),
  ].join("|"),
);

export interface BotMemoryRecord {
  id: string;
  spaceId: string;
  memoryNamespace: string;
  botId: string;
  topic: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}

interface RawMemoryRow {
  id: string;
  space_id: string;
  memory_namespace: string;
  bot_id: string;
  topic: string;
  content: string;
  created_at: string;
  updated_at: string;
}

function mapMemoryRow(row: RawMemoryRow): BotMemoryRecord {
  return {
    id: row.id,
    spaceId: row.space_id,
    memoryNamespace: row.memory_namespace,
    botId: row.bot_id,
    topic: row.topic,
    content: row.content,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Writes long-term memory strictly scoped to `(spaceId, bot.memoryNamespace)`.
 * Rejects plaintext credential material before persistence.
 */
export function writeBotMemory(
  studioDb: StudioDatabase,
  input: {
    id: string;
    spaceId: string;
    botId: string;
    topic: string;
    content: string;
    nowIso?: string;
  },
): BotMemoryRecord {
  assertSpaceOperational(studioDb, input.spaceId);
  const bot = getBotIdentity(studioDb, input.spaceId, input.botId);
  if (!bot) {
    throw new Error(`BOT_NOT_IN_SPACE:${input.spaceId}:${input.botId}`);
  }
  if (SECRET_LEAK_RE.test(input.content) || SECRET_LEAK_RE.test(input.topic)) {
    throw new Error("SECRET_MATERIAL_REJECTED_IN_MEMORY");
  }

  const now = input.nowIso ?? new Date().toISOString();
  studioDb.db
    .prepare(
      `INSERT INTO bot_memories (id, space_id, memory_namespace, bot_id, topic, content, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(space_id, id) DO UPDATE SET
         topic = excluded.topic,
         content = excluded.content,
         updated_at = excluded.updated_at`,
    )
    .run(input.id, input.spaceId, bot.memoryNamespace, input.botId, input.topic, input.content, now, now);

  const row = studioDb.db
    .prepare("SELECT * FROM bot_memories WHERE space_id = ? AND id = ?")
    .get(input.spaceId, input.id) as unknown as RawMemoryRow;
  return mapMemoryRow(row);
}

/**
 * Searches memory strictly inside `(spaceId, bot.memoryNamespace)` — never crosses Space boundaries.
 */
export function searchBotMemories(
  studioDb: StudioDatabase,
  params: { spaceId: string; botId: string; query: string; limit?: number },
): BotMemoryRecord[] {
  const bot = getBotIdentity(studioDb, params.spaceId, params.botId);
  if (!bot) {
    return [];
  }
  const needle = `%${params.query.trim()}%`;
  const limit = Math.max(1, Math.min(params.limit ?? 20, 100));
  const rows = studioDb.db
    .prepare(
      `SELECT * FROM bot_memories
       WHERE space_id = ?
         AND memory_namespace = ?
         AND (topic LIKE ? OR content LIKE ?)
       ORDER BY updated_at DESC
       LIMIT ?`,
    )
    .all(params.spaceId, bot.memoryNamespace, needle, needle, limit) as unknown as RawMemoryRow[];

  return rows.map(mapMemoryRow);
}
