import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getSchemaVersion, migrateUp } from "./migrations";

export interface StudioDatabaseOptions {
  dbPath: string;
  hostId: string;
}

export class StudioDatabase {
  public readonly db: DatabaseSync;
  public readonly hostId: string;
  public readonly dbPath: string;
  private closed = false;
  private txDepth = 0;

  public constructor(options: StudioDatabaseOptions) {
    this.hostId = options.hostId;
    this.dbPath = options.dbPath;
    if (options.dbPath !== ":memory:") {
      mkdirSync(dirname(options.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(options.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    migrateUp(this.db);
  }

  public get schemaVersion(): number {
    return getSchemaVersion(this.db);
  }

  /**
   * Single-writer host authority check (ADR-009):
   * refuses mutations on any Space whose authorityHostId does not match this host.
   */
  public assertSpaceWriteAuthority(spaceId: string): void {
    const row = this.db
      .prepare("SELECT authority_host_id FROM spaces WHERE id = ?")
      .get(spaceId) as { authority_host_id: string } | undefined;

    if (!row) {
      throw new Error(`SPACE_NOT_FOUND:${spaceId}`);
    }
    if (row.authority_host_id !== this.hostId) {
      throw new Error(
        `NON_AUTHORITY_HOST_WRITE_DENIED:${spaceId}:expected=${row.authority_host_id}:actual=${this.hostId}`,
      );
    }
  }

  public transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      const sp = `sp_${this.txDepth}`;
      // Only bump depth after the SAVEPOINT actually succeeds so a failure never leaks depth.
      this.db.exec(`SAVEPOINT ${sp}`);
      this.txDepth += 1;
      try {
        const result = fn();
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (error) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        } catch {
          // Preserve the original error.
        }
        throw error;
      } finally {
        this.txDepth -= 1;
      }
    }

    // Only mark the outer transaction active after BEGIN IMMEDIATE succeeds (e.g. not SQLITE_BUSY).
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth = 1;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Preserve the original error.
      }
      throw error;
    } finally {
      this.txDepth = 0;
    }
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
