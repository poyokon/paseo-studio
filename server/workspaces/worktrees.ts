import type { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";

export interface WorktreeRecord {
  id: string;
  spaceId: string;
  projectId: string;
  repoBindingId: string;
  hostId: string;
  branchName: string;
  path: string;
  diskBytes: number;
  dirty: boolean;
  merged: boolean;
  activePreview: boolean;
  status: "active" | "cleaned";
}

export function upsertWorktreeInventory(
  studioDb: StudioDatabase,
  input: Omit<WorktreeRecord, "status"> & { nowIso?: string },
): void {
  assertSpaceOperational(studioDb, input.spaceId);
  const now = input.nowIso ?? new Date().toISOString();
  studioDb.db
    .prepare(
      `INSERT INTO workspace_worktrees (
        id, space_id, project_id, repo_binding_id, host_id, branch_name, path,
        disk_bytes, dirty, merged, active_preview, status, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
      ON CONFLICT(space_id, id) DO UPDATE SET
        disk_bytes = excluded.disk_bytes,
        dirty = excluded.dirty,
        merged = excluded.merged,
        active_preview = excluded.active_preview,
        updated_at = excluded.updated_at`,
    )
    .run(
      input.id,
      input.spaceId,
      input.projectId,
      input.repoBindingId,
      input.hostId,
      input.branchName,
      input.path,
      input.diskBytes,
      input.dirty ? 1 : 0,
      input.merged ? 1 : 0,
      input.activePreview ? 1 : 0,
      now,
    );
}

/**
 * Safe worktree cleanup guard:
 * refuses cleanup if host mismatches, worktree is dirty, branch is unmerged,
 * or an active preview still binds the worktree.
 */
export function evaluateWorktreeCleanup(
  studioDb: StudioDatabase,
  params: { spaceId: string; worktreeId: string },
): { eligible: boolean; reason: string } {
  studioDb.assertSpaceWriteAuthority(params.spaceId);
  const row = studioDb.db
    .prepare("SELECT * FROM workspace_worktrees WHERE space_id = ? AND id = ?")
    .get(params.spaceId, params.worktreeId) as
    | {
        host_id: string;
        dirty: number;
        merged: number;
        active_preview: number;
        status: string;
      }
    | undefined;

  if (!row) return { eligible: false, reason: "WORKTREE_NOT_FOUND" };
  if (row.status === "cleaned") return { eligible: false, reason: "ALREADY_CLEANED" };
  if (row.host_id !== studioDb.hostId) return { eligible: false, reason: "WRONG_HOST" };
  if (row.dirty === 1) return { eligible: false, reason: "WORKTREE_DIRTY" };
  if (row.merged !== 1) return { eligible: false, reason: "WORKTREE_UNMERGED" };
  if (row.active_preview === 1) return { eligible: false, reason: "WORKTREE_ACTIVE_PREVIEW" };
  return { eligible: true, reason: "CLEANUP_ELIGIBLE" };
}
