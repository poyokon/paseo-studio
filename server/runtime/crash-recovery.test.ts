import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claimExecutionRun, recoverInFlightRuns } from "../orchestration/idempotency";
import { StudioRuntime } from "./lifecycle";

describe("SIGKILL crash recovery and fast-returning job submission", () => {
  it("recovers three run states cleanly after a real child process is hard-killed with SIGKILL", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "paseo-studio-crash-"));
    const dbPath = join(tempDir, "studio.db");

    try {
      // Seed DB with 3 in-flight runs: one still-alive worker, one dead external action, one dead local stage.
      const seedRuntime = new StudioRuntime({ dbPath, hostId: "host-1" });
      const now = "2027-01-01T00:00:00.000Z";
      seedRuntime.studioDb.db
        .prepare(
          `INSERT INTO spaces (id, slug, name, authority_host_id, isolation_mode, default_profile, created_at)
           VALUES ('space-alpha', 'space-alpha', 'Alpha', 'host-1', 'logical', 'solo_autonomous', ?)`,
        )
        .run(now);
      seedRuntime.studioDb.db
        .prepare(
          `INSERT INTO projects (id, space_id, title, mode, phase, latest_revision_id, execution_baseline_revision_id, created_at)
           VALUES ('proj-1', 'space-alpha', 'Studio', 'project', 'executing', 'rev-1', 'rev-1', ?)`,
        )
        .run(now);
      seedRuntime.studioDb.db
        .prepare(
          `INSERT INTO milestones
            (id, space_id, project_id, seq, title, execution_baseline_revision_id, status, last_progress_at)
           VALUES ('ms-1', 'space-alpha', 'proj-1', 1, 'M1', 'rev-1', 'active', ?)`,
        )
        .run(now);

      // Fast-returning job deduplication check.
      const job1 = seedRuntime.submitJob({
        spaceId: "space-alpha",
        requestId: "req-job-1",
        kind: "milestone.advance",
        payloadJson: "{}",
      });
      const job2 = seedRuntime.submitJob({
        spaceId: "space-alpha",
        requestId: "req-job-1",
        kind: "milestone.advance",
        payloadJson: "{}",
      });
      expect(job1.disposition).toBe("queued");
      expect(job2).toEqual({ jobId: job1.jobId, disposition: "deduplicated" });
      seedRuntime.close();

      // Spawn a real Node subprocess that opens the WAL DB, claims 3 runs, signals READY, then gets SIGKILL'd.
      const workerScript = `
        import { DatabaseSync } from "node:sqlite";
        const db = new DatabaseSync(process.env.STUDIO_DB_PATH);
        db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
        const now = "2027-01-01T00:01:00.000Z";
        const stmt = db.prepare(\`
          INSERT INTO execution_runs (
            id, space_id, project_id, milestone_id, issue_id,
            execution_baseline_revision_id, stage, target_key, attempt_no,
            request_id, fencing_token, external_action_key,
            commit_sha_by_repo_json, candidate_manifest_hash, status, started_at, ended_at
          ) VALUES (?, 'space-alpha', 'proj-1', 'ms-1', NULL, 'rev-1', ?, ?, 1, ?, 1, ?, '{}', NULL, 'running', ?, NULL)
        \`);
        stmt.run("run-alive", "implement", "issue-1", "req-alive", null, now);
        stmt.run("run-ext-dead", "delivery", "repo-core", "req-ext", "ext-key-1", now);
        stmt.run("run-local-dead", "implement", "issue-2", "req-local", null, now);
        process.stdout.write("READY\\n");
        setInterval(() => {}, 1000);
      `;

      const child = spawn(process.execPath, ["--input-type=module", "-e", workerScript], {
        env: { ...process.env, STUDIO_DB_PATH: dbPath },
        stdio: ["ignore", "pipe", "pipe"],
      });

      await new Promise<void>((resolve, reject) => {
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        child.stdout.on("data", (chunk: Buffer) => {
          if (chunk.toString().includes("READY")) resolve();
        });
        child.on("exit", (code) => reject(new Error(`child exited prematurely (${code}): ${stderr}`)));
      });

      // Hard-kill the subprocess simulating Paseo's 4-second reload SIGKILL.
      child.kill("SIGKILL");
      await new Promise<void>((resolve) => {
        child.on("close", () => resolve());
      });

      // Re-open in a fresh runtime instance and run three-state recovery.
      const recoveredRuntime = new StudioRuntime({ dbPath, hostId: "host-1" });
      try {
        const result = recoverInFlightRuns(recoveredRuntime.studioDb, {
          spaceId: "space-alpha",
          isWorkerAlive: (run) => run.id === "run-alive",
        });

        expect(result).toEqual({
          keptRunning: ["run-alive"],
          markedExternalUnknown: ["run-ext-dead"],
          markedFailed: ["run-local-dead"],
        });

        // External unknown must block creating attempt 2.
        const blocked = claimExecutionRun(recoveredRuntime.studioDb, {
          id: "run-ext-retry",
          spaceId: "space-alpha",
          projectId: "proj-1",
          milestoneId: "ms-1",
          executionBaselineRevisionId: "rev-1",
          stage: "delivery",
          targetKey: "repo-core",
          attemptNo: 2,
          requestId: "req-ext-2",
        });
        expect(blocked).toEqual({ outcome: "blocked_external_unknown", previousRunId: "run-ext-dead" });

        // Local dead stage CAN be claimed as attempt 2 with incremented fencingToken = 2.
        const retried = claimExecutionRun(recoveredRuntime.studioDb, {
          id: "run-local-retry",
          spaceId: "space-alpha",
          projectId: "proj-1",
          milestoneId: "ms-1",
          executionBaselineRevisionId: "rev-1",
          stage: "implement",
          targetKey: "issue-2",
          attemptNo: 2,
          requestId: "req-local-2",
        });
        expect(retried.outcome).toBe("claimed");
        if (retried.outcome === "claimed") {
          expect(retried.run.fencingToken).toBe(2);
        }
      } finally {
        recoveredRuntime.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
