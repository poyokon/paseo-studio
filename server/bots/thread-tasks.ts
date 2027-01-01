import type { ThreadTask } from "../../shared/studio";
import type { StudioDatabase } from "../db/client";
import { getBotIdentity, isBotAllowedForProject } from "./identity";

export function assertTaskOrigin(
  db: StudioDatabase,
  input: {
    spaceId: string;
    parentThreadId?: string | null;
    projectId?: string | null;
    fromBotId?: string;
  },
) {
  if (input.parentThreadId == null) return;
  const thread = db.db
    .prepare(
      `SELECT bot_id, project_id, status FROM bot_threads
    WHERE space_id = ? AND id = ?`,
    )
    .get(input.spaceId, input.parentThreadId);
  if (!thread) throw new Error("PARENT_THREAD_NOT_IN_SPACE");
  const bot = getBotIdentity(db, input.spaceId, String(thread.bot_id));
  if (
    thread.status !== "active" ||
    thread.project_id !== (input.projectId ?? null) ||
    (input.fromBotId !== undefined && input.fromBotId !== thread.bot_id) ||
    !bot ||
    (input.projectId && !isBotAllowedForProject(bot, input.projectId))
  ) {
    throw new Error("TASK_THREAD_MISMATCH");
  }
}

// Called in the same transaction as the first persisted task state. Never
// infer ownership of old tasks from a bot name or a shared project.
export function linkTask(
  db: StudioDatabase,
  spaceId: string,
  threadId: string,
  task: { delegationId: string } | { runId: string },
  at: string,
) {
  const delegation = "delegationId" in task;
  db.db
    .prepare(
      `INSERT INTO thread_tasks (space_id, thread_id, delegation_id, run_id, steps_json)
    VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      spaceId,
      threadId,
      delegation ? task.delegationId : null,
      delegation ? null : task.runId,
      JSON.stringify([{ stage: delegation ? "queued" : "worktree", at }]),
    );
}

export function readThreadTasks(db: StudioDatabase, spaceId: string, threadId: string): ThreadTask[] {
  db.assertSpaceWriteAuthority(spaceId);
  const rows = db.db
    .prepare(
      `
    SELECT t.thread_id AS threadId, t.steps_json AS steps, COALESCE(d.id, r.run_id) AS id,
      CASE WHEN d.id IS NULL THEN 'run' ELSE 'delegation' END AS kind,
      COALESCE(d.title, m.title) AS title, COALESCE(b.name, r.provider) AS owner,
      COALESCE(d.status, r.stage) AS stage, COALESCE(d.created_at, r.started_at) AS startedAt,
      COALESCE(d.updated_at, r.updated_at) AS updatedAt,
      CASE WHEN d.status = 'completed' THEN d.receipt_summary END AS receipt,
      CASE WHEN d.status = 'failed' THEN d.receipt_summary ELSE r.error END AS error,
      COALESCE(r.changed_files_json, '[]') AS files, r.branch_name AS branch,
      r.candidate_sha AS "commit", r.preview_url AS previewUrl,
      (SELECT json_group_array(json_object('kind', a.kind, 'outcome', a.outcome, 'count', a.executed_test_count))
       FROM verification_artifacts a WHERE a.space_id = t.space_id AND a.run_id = t.run_id) AS checks
    FROM thread_tasks t
    JOIN bot_threads h ON h.space_id = t.space_id AND h.id = t.thread_id
    LEFT JOIN bot_delegations d ON d.space_id = t.space_id AND d.id = t.delegation_id
      AND d.from_bot_id = h.bot_id AND d.project_id IS h.project_id
    LEFT JOIN bot_identities b ON b.space_id = t.space_id AND b.id = d.to_bot_id
    LEFT JOIN real_execution_state r ON r.space_id = t.space_id AND r.run_id = t.run_id
      AND r.project_id = h.project_id
    LEFT JOIN milestones m ON m.space_id = t.space_id AND m.id = r.milestone_id AND m.project_id = r.project_id
    WHERE t.space_id = ? AND t.thread_id = ? AND (b.id IS NOT NULL OR m.id IS NOT NULL)
    ORDER BY startedAt, t.rowid`,
    )
    .all(spaceId, threadId) as unknown as (Omit<ThreadTask, "files" | "checks" | "steps"> & {
    files: string;
    checks: string;
    steps: string;
  })[];
  return rows.map((r) => ({
    ...r,
    files: JSON.parse(r.files),
    checks: JSON.parse(r.checks),
    steps: JSON.parse(r.steps),
  }));
}
