import type { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";

export function startMilestoneExecution(
  studioDb: StudioDatabase,
  params: { spaceId: string; projectId: string; milestoneId: string; nowIso?: string },
): void {
  assertSpaceOperational(studioDb, params.spaceId);
  const now = params.nowIso ?? new Date().toISOString();
  studioDb.transaction(() => {
    studioDb.db
      .prepare("UPDATE projects SET phase = 'executing' WHERE space_id = ? AND id = ?")
      .run(params.spaceId, params.projectId);
    studioDb.db
      .prepare(
        `UPDATE milestones
         SET status = 'active', last_progress_at = ?
         WHERE space_id = ? AND project_id = ? AND id = ?`,
      )
      .run(now, params.spaceId, params.projectId, params.milestoneId);
  });
}
