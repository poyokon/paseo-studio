import { randomUUID } from "node:crypto";
import { STUDIO_PLUGIN_ID, type StudioStatus } from "../../shared/studio";
import { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";

export interface SubmitStudioJobInput {
  spaceId: string;
  requestId: string;
  kind: string;
  payloadJson: string;
}

export interface SubmitStudioJobResult {
  jobId: string;
  disposition: "queued" | "deduplicated";
}

export class StudioRuntime {
  public readonly studioDb: StudioDatabase;
  private readonly startedAtMs: number;
  private closed = false;

  public constructor(options: { dbPath: string; hostId: string }) {
    this.studioDb = new StudioDatabase(options);
    this.startedAtMs = Date.now();
  }

  public readStatus(): StudioStatus {
    const spaceRow = this.studioDb.db
      .prepare("SELECT COUNT(*) AS count FROM spaces WHERE authority_host_id = ?")
      .get(this.studioDb.hostId) as { count: number };
    const runRow = this.studioDb.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM execution_runs
         WHERE space_id IN (SELECT id FROM spaces WHERE authority_host_id = ?)
           AND status IN ('queued', 'running')`,
      )
      .get(this.studioDb.hostId) as { count: number };
    const briefRow = this.studioDb.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM decision_briefs
         WHERE space_id IN (SELECT id FROM spaces WHERE authority_host_id = ?)
           AND status = 'pending'`,
      )
      .get(this.studioDb.hostId) as { count: number };

    return {
      pluginId: STUDIO_PLUGIN_ID,
      hostId: this.studioDb.hostId,
      schemaVersion: this.studioDb.schemaVersion,
      spaceCount: Number(spaceRow.count ?? 0),
      activeRunCount: Number(runRow.count ?? 0),
      pendingBriefCount: Number(briefRow.count ?? 0),
      uptimeMs: Math.max(0, Date.now() - this.startedAtMs),
    };
  }

  /**
   * Fast-returning idempotent job submission (never holds RPC open for long execution).
   */
  public submitJob(input: SubmitStudioJobInput): SubmitStudioJobResult {
    assertSpaceOperational(this.studioDb, input.spaceId);

    return this.studioDb.transaction(() => {
      const existing = this.studioDb.db
        .prepare("SELECT id FROM studio_jobs WHERE space_id = ? AND request_id = ?")
        .get(input.spaceId, input.requestId) as { id: string } | undefined;

      if (existing) {
        return { jobId: existing.id, disposition: "deduplicated" };
      }

      const jobId = `job_${randomUUID()}`;
      const now = new Date().toISOString();
      this.studioDb.db
        .prepare(
          `INSERT INTO studio_jobs (id, space_id, request_id, kind, payload_json, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)`,
        )
        .run(jobId, input.spaceId, input.requestId, input.kind, input.payloadJson, now, now);

      return { jobId, disposition: "queued" };
    });
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.studioDb.close();
  }
}
