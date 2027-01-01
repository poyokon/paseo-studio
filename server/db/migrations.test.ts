import { describe, expect, it } from "vitest";
import { StudioDatabase } from "./client";
import { getSchemaVersion, migrateDown, migrateUp } from "./migrations";

describe("SQLite migrations, space foreign keys, and single-writer authority", () => {
  it("supports transactional up -> down -> up rollback without leaving stale schema", () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-alpha" });
    try {
      expect(studioDb.schemaVersion).toBe(11);

      const revertedToV1 = migrateDown(studioDb.db, 1);
      expect(revertedToV1).toBe(1);
      const botTablesAfterV1 = studioDb.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'bot_identities'")
        .all();
      expect(botTablesAfterV1).toHaveLength(0);

      const revertedVersion = migrateDown(studioDb.db, 0);
      expect(revertedVersion).toBe(0);
      expect(getSchemaVersion(studioDb.db)).toBe(0);

      const remainingTables = studioDb.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'spaces'")
        .all();
      expect(remainingTables).toHaveLength(0);

      const reappliedVersion = migrateUp(studioDb.db);
      expect(reappliedVersion).toBe(11);
    } finally {
      studioDb.close();
    }
  });

  it("enforces composite space_id foreign keys and rejects cross-space references", () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-alpha" });
    try {
      const now = "2027-01-01T00:00:00.000Z";
      studioDb.db
        .prepare(
          `INSERT INTO spaces (id, slug, name, authority_host_id, isolation_mode, default_profile, created_at)
           VALUES (?, ?, ?, ?, 'logical', 'solo_autonomous', ?)`,
        )
        .run("space-a", "space-a", "Space A", "host-alpha", now);
      studioDb.db
        .prepare(
          `INSERT INTO spaces (id, slug, name, authority_host_id, isolation_mode, default_profile, created_at)
           VALUES (?, ?, ?, ?, 'logical', 'solo_autonomous', ?)`,
        )
        .run("space-b", "space-b", "Space B", "host-alpha", now);

      studioDb.db
        .prepare(
          `INSERT INTO projects (id, space_id, title, mode, phase, created_at)
           VALUES ('proj-1', 'space-a', 'Project One', 'project', 'plan_design', ?)`,
        )
        .run(now);

      // Attempting to insert a milestone in space-b pointing to space-a's proj-1 must fail FK check.
      expect(() => {
        studioDb.db
          .prepare(
            `INSERT INTO milestones
              (id, space_id, project_id, seq, title, execution_baseline_revision_id, status, last_progress_at)
             VALUES ('ms-1', 'space-b', 'proj-1', 1, 'Cross Space', 'rev-1', 'planned', ?)`,
          )
          .run(now);
      }).toThrow();
    } finally {
      studioDb.close();
    }
  });

  it("blocks writes on spaces owned by another authorityHostId", () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-secondary" });
    try {
      studioDb.db
        .prepare(
          `INSERT INTO spaces (id, slug, name, authority_host_id, isolation_mode, default_profile, created_at)
           VALUES ('space-remote', 'space-remote', 'Remote Space', 'host-primary', 'dedicated_host', 'team_governed', ?)`,
        )
        .run("2027-01-01T00:00:00.000Z");

      expect(() => studioDb.assertSpaceWriteAuthority("space-remote")).toThrow(
        /NON_AUTHORITY_HOST_WRITE_DENIED/,
      );
    } finally {
      studioDb.close();
    }
  });
});
