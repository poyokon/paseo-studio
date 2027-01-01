import { randomUUID } from "node:crypto";
import type { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";

export type SpaceScope = "global_personal" | string;

function assertScopeWritable(studioDb: StudioDatabase, spaceScope: SpaceScope): void {
  if (spaceScope !== "global_personal") {
    assertSpaceOperational(studioDb, spaceScope);
  }
}

export interface StudioTodoRecord {
  id: string;
  spaceScope: SpaceScope;
  title: string;
  linkedProjectId: string | null;
  linkedIssueId: string | null;
  assigneeBotId: string | null;
  status: "open" | "done" | "closed";
  updatedAt: string;
}

export interface PromptAssistSettings {
  nextPromptEnabled: boolean;
  autoTitleEnabled: boolean;
  outlineEnabled: boolean;
}

export function createTodo(
  studioDb: StudioDatabase,
  input: {
    id: string;
    spaceScope: SpaceScope;
    title: string;
    linkedProjectId?: string | null;
    linkedIssueId?: string | null;
    nowIso?: string;
  },
): StudioTodoRecord {
  assertScopeWritable(studioDb, input.spaceScope);
  const now = input.nowIso ?? new Date().toISOString();
  studioDb.db
    .prepare(
      `INSERT INTO studio_todos (
        id, space_scope, title, linked_project_id, linked_issue_id, assignee_bot_id,
        status, delete_token, delete_token_expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, NULL, 'open', NULL, NULL, ?, ?)`,
    )
    .run(
      input.id,
      input.spaceScope,
      input.title,
      input.linkedProjectId ?? null,
      input.linkedIssueId ?? null,
      now,
      now,
    );

  return {
    id: input.id,
    spaceScope: input.spaceScope,
    title: input.title,
    linkedProjectId: input.linkedProjectId ?? null,
    linkedIssueId: input.linkedIssueId ?? null,
    assigneeBotId: null,
    status: "open",
    updatedAt: now,
  };
}

/**
 * Assigning a lightweight Todo NEVER implicitly launches factory or agent execution (#10).
 */
export function assignTodo(
  studioDb: StudioDatabase,
  params: { spaceScope: SpaceScope; todoId: string; assigneeBotId: string; nowIso?: string },
): { updated: boolean; executionStarted: false } {
  assertScopeWritable(studioDb, params.spaceScope);
  const now = params.nowIso ?? new Date().toISOString();
  const res = studioDb.db
    .prepare(
      `UPDATE studio_todos
       SET assignee_bot_id = ?, updated_at = ?
       WHERE id = ? AND space_scope = ?`,
    )
    .run(params.assigneeBotId, now, params.todoId, params.spaceScope);
  return { updated: Number(res.changes) === 1, executionStarted: false };
}

export function requestTodoDeleteConfirmation(
  studioDb: StudioDatabase,
  params: { spaceScope: SpaceScope; todoId: string; expiresAtIso: string },
): { token: string; expiresAtIso: string } {
  assertScopeWritable(studioDb, params.spaceScope);
  if (Number.isNaN(Date.parse(params.expiresAtIso))) {
    throw new Error("INVALID_DELETE_EXPIRY");
  }
  const token = `del_${randomUUID()}`;
  studioDb.db
    .prepare(
      `UPDATE studio_todos
       SET delete_token = ?, delete_token_expires_at = ?
       WHERE id = ? AND space_scope = ?`,
    )
    .run(token, params.expiresAtIso, params.todoId, params.spaceScope);
  return { token, expiresAtIso: params.expiresAtIso };
}

export function confirmTodoDelete(
  studioDb: StudioDatabase,
  params: { spaceScope: SpaceScope; todoId: string; token: string; nowIso?: string },
): { deleted: boolean; reason: string } {
  assertScopeWritable(studioDb, params.spaceScope);
  const row = studioDb.db
    .prepare(
      `SELECT delete_token, delete_token_expires_at
       FROM studio_todos
       WHERE id = ? AND space_scope = ?`,
    )
    .get(params.todoId, params.spaceScope) as
    | { delete_token: string | null; delete_token_expires_at: string | null }
    | undefined;

  if (!row || !row.delete_token || row.delete_token !== params.token) {
    return { deleted: false, reason: "INVALID_DELETE_TOKEN" };
  }
  const nowMs = Date.parse(params.nowIso ?? new Date().toISOString());
  const expiresMs = row.delete_token_expires_at ? Date.parse(row.delete_token_expires_at) : Number.NaN;
  if (Number.isNaN(nowMs) || Number.isNaN(expiresMs) || expiresMs <= nowMs) {
    return { deleted: false, reason: "DELETE_TOKEN_EXPIRED" };
  }

  studioDb.db
    .prepare("DELETE FROM studio_todos WHERE id = ? AND space_scope = ?")
    .run(params.todoId, params.spaceScope);
  return { deleted: true, reason: "DELETED" };
}

/**
 * Strictly reads Todos inside `spaceScope`; never exposes another Space's private items.
 */
export function listScopedTodos(
  studioDb: StudioDatabase,
  spaceScope: SpaceScope,
): StudioTodoRecord[] {
  const rows = studioDb.db
    .prepare(
      `SELECT id, space_scope, title, linked_project_id, linked_issue_id, assignee_bot_id, status, updated_at
       FROM studio_todos
       WHERE space_scope = ?
       ORDER BY updated_at DESC`,
    )
    .all(spaceScope) as Array<{
    id: string;
    space_scope: string;
    title: string;
    linked_project_id: string | null;
    linked_issue_id: string | null;
    assignee_bot_id: string | null;
    status: "open" | "done" | "closed";
    updated_at: string;
  }>;

  return rows.map((r) => ({
    id: r.id,
    spaceScope: r.space_scope,
    title: r.title,
    linkedProjectId: r.linked_project_id,
    linkedIssueId: r.linked_issue_id,
    assigneeBotId: r.assignee_bot_id,
    status: r.status,
    updatedAt: r.updated_at,
  }));
}

export function savePromptBookmark(
  studioDb: StudioDatabase,
  input: { id: string; spaceScope: SpaceScope; label: string; promptText: string; sortOrder: number },
): void {
  assertScopeWritable(studioDb, input.spaceScope);
  studioDb.db
    .prepare(
      `INSERT INTO prompt_bookmarks (id, space_scope, label, prompt_text, sort_order, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(space_scope, id) DO UPDATE SET
         label = excluded.label,
         prompt_text = excluded.prompt_text,
         sort_order = excluded.sort_order,
         updated_at = excluded.updated_at`,
    )
    .run(
      input.id,
      input.spaceScope,
      input.label,
      input.promptText,
      input.sortOrder,
      new Date().toISOString(),
    );
}

export function listPromptBookmarks(
  studioDb: StudioDatabase,
  spaceScope: SpaceScope,
): Array<{ id: string; label: string; promptText: string; sortOrder: number }> {
  const rows = studioDb.db
    .prepare(
      `SELECT id, label, prompt_text, sort_order
       FROM prompt_bookmarks
       WHERE space_scope = ?
       ORDER BY sort_order ASC, id ASC`,
    )
    .all(spaceScope) as Array<{
    id: string;
    label: string;
    prompt_text: string;
    sort_order: number;
  }>;
  return rows.map((r) => ({
    id: r.id,
    label: r.label,
    promptText: r.prompt_text,
    sortOrder: r.sort_order,
  }));
}

/**
 * Session Outline (#24): completely decoupled from Next Prompt prediction settings (#23).
 */
export function upsertSessionOutline(
  studioDb: StudioDatabase,
  input: {
    id: string;
    spaceScope: SpaceScope;
    threadId: string;
    chapters: string[];
    notes: string[];
    assistSettings: PromptAssistSettings;
  },
): { saved: boolean; reason: string } {
  if (!input.assistSettings.outlineEnabled) {
    return { saved: false, reason: "OUTLINE_DISABLED" };
  }
  assertScopeWritable(studioDb, input.spaceScope);
  studioDb.db
    .prepare(
      `INSERT INTO session_outlines (id, space_scope, thread_id, chapters_json, notes_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(space_scope, thread_id) DO UPDATE SET
         chapters_json = excluded.chapters_json,
         notes_json = excluded.notes_json,
         updated_at = excluded.updated_at`,
    )
    .run(
      input.id,
      input.spaceScope,
      input.threadId,
      JSON.stringify(input.chapters),
      JSON.stringify(input.notes),
      new Date().toISOString(),
    );
  return { saved: true, reason: "SAVED" };
}

/**
 * Auto-title helper (#23): never overwrites a user-specified title.
 */
export function computeThreadTitle(params: {
  userSetTitle: string | null;
  generatedTitle: string;
  autoTitleEnabled: boolean;
}): string {
  if (params.userSetTitle && params.userSetTitle.trim().length > 0) {
    return params.userSetTitle;
  }
  if (!params.autoTitleEnabled) {
    return "Untitled Thread";
  }
  return params.generatedTitle.trim() || "Untitled Thread";
}

/**
 * Optional Sidebar Read/Pending Sync (#01 / #02):
 * strictly separates `read` from `approved` — reading thread A never clears thread B or its pending approval.
 */
export class SidebarPendingTracker {
  private readonly items = new Map<
    string,
    { threadId: string; unread: boolean; pendingApproval: boolean }
  >();

  public markPendingApproval(threadId: string): void {
    this.items.set(threadId, { threadId, unread: true, pendingApproval: true });
  }

  public markRead(threadId: string): void {
    const existing = this.items.get(threadId);
    if (!existing) return;
    existing.unread = false;
  }

  public resolveApproval(threadId: string): void {
    const existing = this.items.get(threadId);
    if (!existing) return;
    existing.pendingApproval = false;
  }

  public getState(threadId: string): { unread: boolean; pendingApproval: boolean } | null {
    const item = this.items.get(threadId);
    return item ? { unread: item.unread, pendingApproval: item.pendingApproval } : null;
  }
}
