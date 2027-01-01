import type { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";

export interface ScheduleRecord {
  id: string;
  spaceId: string;
  sourceKind: "host_readonly" | "studio_script";
  name: string;
  cronExpr: string;
  timezone: string;
  enabled: boolean;
  failureThreshold: number;
  consecutiveFailures: number;
  lastStatus: string;
}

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

export function registerSchedule(
  studioDb: StudioDatabase,
  input: {
    id: string;
    spaceId: string;
    sourceKind: "host_readonly" | "studio_script";
    name: string;
    cronExpr: string;
    timezone: string;
    failureThreshold?: number;
    nowIso?: string;
  },
): ScheduleRecord {
  assertSpaceOperational(studioDb, input.spaceId);
  const now = input.nowIso ?? new Date().toISOString();
  studioDb.db
    .prepare(
      `INSERT INTO studio_schedules (
        id, space_id, source_kind, name, cron_expr, timezone, enabled,
        failure_threshold, consecutive_failures, alert_active, last_status, last_run_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 0, 0, 'never_run', NULL, ?)`,
    )
    .run(
      input.id,
      input.spaceId,
      input.sourceKind,
      input.name,
      input.cronExpr,
      input.timezone,
      input.failureThreshold ?? 2,
      now,
    );

  return {
    id: input.id,
    spaceId: input.spaceId,
    sourceKind: input.sourceKind,
    name: input.name,
    cronExpr: input.cronExpr,
    timezone: input.timezone,
    enabled: true,
    failureThreshold: input.failureThreshold ?? 2,
    consecutiveFailures: 0,
    lastStatus: "never_run",
  };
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
 * Safe worktree cleanup guard (#04 / #05):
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

export interface HostSnapshot {
  hostId: string;
  online: boolean;
  entities: Array<{ spaceId: string; entityId: string; label: string }>;
}

export interface AggregatedHostEntity {
  compositeKey: string;
  hostId: string;
  spaceId: string;
  entityId: string;
  label: string;
  stale: boolean;
}

/**
 * Multi-host read-only aggregator (#31 + ADR-009):
 * scopes every entity by `(hostId, spaceId, entityId)` so two hosts with identical IDs
 * never collide, marks offline host rows stale, and rejects writes when the authority host is offline.
 */
export class MultiHostCoordinator {
  private readonly hosts = new Map<string, HostSnapshot>();

  public upsertHostSnapshot(snapshot: HostSnapshot): void {
    this.hosts.set(snapshot.hostId, snapshot);
  }

  public listAggregatedEntities(): AggregatedHostEntity[] {
    const out: AggregatedHostEntity[] = [];
    for (const host of this.hosts.values()) {
      for (const item of host.entities) {
        out.push({
          compositeKey: `${host.hostId}::${item.spaceId}::${item.entityId}`,
          hostId: host.hostId,
          spaceId: item.spaceId,
          entityId: item.entityId,
          label: item.label,
          stale: !host.online,
        });
      }
    }
    return out;
  }

  public resolveWriteTarget(params: {
    authorityHostId: string;
  }): { allowed: true; targetHostId: string } | { allowed: false; reason: string } {
    const host = this.hosts.get(params.authorityHostId);
    if (!host || !host.online) {
      return { allowed: false, reason: "AUTHORITY_HOST_OFFLINE" };
    }
    return { allowed: true, targetHostId: host.hostId };
  }
}
