import { type BotKind, findRoleTemplate } from "../../shared/templates";
import type { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";

export interface BotProjectScope {
  mode: "all_in_space" | "explicit";
  projectIds: string[];
}

export interface BotToolPolicy {
  allowedTools: string[];
  allowedSkills: string[];
  allowedMcpServers: string[];
  readOnly: boolean;
  autoApproveTools: string[];
}

export interface BotIdentityRecord {
  id: string;
  spaceId: string;
  name: string;
  kind: BotKind;
  roleTemplateId: string;
  provider: string;
  model: string;
  thinkingOptionId: string;
  projectScope: BotProjectScope;
  memoryNamespace: string;
  toolPolicy: BotToolPolicy;
  hidden: boolean;
  createdAt: string;
}

export interface CreateBotIdentityInput {
  id: string;
  spaceId: string;
  name: string;
  roleTemplateId: string;
  kind?: BotKind;
  provider?: string;
  model?: string;
  thinkingOptionId?: string;
  projectScope?: BotProjectScope;
  memoryNamespace?: string;
  toolPolicy?: Partial<BotToolPolicy>;
  createdAt?: string;
}

interface RawBotRow {
  id: string;
  space_id: string;
  name: string;
  kind: BotKind;
  role_template_id: string;
  provider: string;
  model: string;
  thinking_option_id: string;
  project_scope_json: string;
  memory_namespace: string;
  tool_policy_json: string;
  hidden: number;
  created_at: string;
}

function mapBotRow(row: RawBotRow): BotIdentityRecord {
  return {
    id: row.id,
    spaceId: row.space_id,
    name: row.name,
    kind: row.kind,
    roleTemplateId: row.role_template_id,
    provider: row.provider,
    model: row.model,
    thinkingOptionId: row.thinking_option_id,
    projectScope: JSON.parse(row.project_scope_json) as BotProjectScope,
    memoryNamespace: row.memory_namespace,
    toolPolicy: JSON.parse(row.tool_policy_json) as BotToolPolicy,
    hidden: row.hidden === 1,
    createdAt: row.created_at,
  };
}

/**
 * Instantiates a BotIdentity strictly inside a single Space.
 * Even when two Spaces instantiate the same roleTemplateId and display name,
 * their identities, memory namespaces, and policies remain completely separate.
 */
export function createBotIdentity(
  studioDb: StudioDatabase,
  input: CreateBotIdentityInput,
): BotIdentityRecord {
  assertSpaceOperational(studioDb, input.spaceId);
  const template = findRoleTemplate(input.roleTemplateId);
  if (!template) {
    throw new Error(`UNKNOWN_ROLE_TEMPLATE:${input.roleTemplateId}`);
  }

  const kind = input.kind ?? template.kind;
  const provider = input.provider ?? template.defaultProvider;
  const model = input.model ?? template.defaultModel;
  const thinkingOptionId = input.thinkingOptionId ?? template.defaultThinkingOptionId;
  const projectScope: BotProjectScope = input.projectScope ?? {
    mode: "all_in_space",
    projectIds: [],
  };
  const memoryNamespace = input.memoryNamespace ?? `${input.spaceId}:${input.id}`;
  const toolPolicy: BotToolPolicy = {
    allowedTools: input.toolPolicy?.allowedTools ?? [...template.defaultAllowedTools],
    allowedSkills: input.toolPolicy?.allowedSkills ?? [],
    allowedMcpServers: input.toolPolicy?.allowedMcpServers ?? [],
    readOnly: input.toolPolicy?.readOnly ?? template.defaultReadOnly,
    autoApproveTools: input.toolPolicy?.autoApproveTools ?? [],
  };
  const createdAt = input.createdAt ?? new Date().toISOString();

  studioDb.db
    .prepare(
      `INSERT INTO bot_identities (
        id, space_id, name, kind, role_template_id,
        provider, model, thinking_option_id,
        project_scope_json, memory_namespace, tool_policy_json, hidden, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    )
    .run(
      input.id,
      input.spaceId,
      input.name,
      kind,
      input.roleTemplateId,
      provider,
      model,
      thinkingOptionId,
      JSON.stringify(projectScope),
      memoryNamespace,
      JSON.stringify(toolPolicy),
      createdAt,
    );

  return getBotIdentity(studioDb, input.spaceId, input.id)!;
}

export function getBotIdentity(
  studioDb: StudioDatabase,
  spaceId: string,
  botId: string,
): BotIdentityRecord | null {
  const row = studioDb.db
    .prepare("SELECT * FROM bot_identities WHERE space_id = ? AND id = ?")
    .get(spaceId, botId) as unknown as RawBotRow | undefined;
  return row ? mapBotRow(row) : null;
}

export function listSpaceBots(
  studioDb: StudioDatabase,
  spaceId: string,
  options?: { includeHidden?: boolean },
): BotIdentityRecord[] {
  const sql = options?.includeHidden
    ? "SELECT * FROM bot_identities WHERE space_id = ? ORDER BY created_at ASC"
    : "SELECT * FROM bot_identities WHERE space_id = ? AND hidden = 0 ORDER BY created_at ASC";
  const rows = studioDb.db.prepare(sql).all(spaceId) as unknown as RawBotRow[];
  return rows.map(mapBotRow);
}

export function setBotHidden(
  studioDb: StudioDatabase,
  params: { spaceId: string; botId: string; hidden: boolean },
): boolean {
  studioDb.assertSpaceWriteAuthority(params.spaceId);
  const res = studioDb.db
    .prepare("UPDATE bot_identities SET hidden = ? WHERE space_id = ? AND id = ?")
    .run(params.hidden ? 1 : 0, params.spaceId, params.botId);
  return Number(res.changes) > 0;
}

export function isBotAllowedForProject(bot: BotIdentityRecord, projectId: string): boolean {
  if (bot.projectScope.mode === "all_in_space") return true;
  return bot.projectScope.projectIds.includes(projectId);
}
