import type { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";

export type SpaceScope = "global_personal" | string;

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

function assertScopeWritable(studioDb: StudioDatabase, spaceScope: SpaceScope): void {
  if (spaceScope !== "global_personal") {
    assertSpaceOperational(studioDb, spaceScope);
  }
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
