import { sha256Hex } from "../../shared/hash";

export interface PluginReleaseManifest {
  version: string;
  commitSha: string;
  bundleContent: string;
  expectedSha256: string;
}

export interface PluginInstallState {
  activeVersion: string;
  activeCommitSha: string;
  rollbackVersion: string | null;
  rollbackCommitSha: string | null;
}

/**
 * Safe Plugin Self-Update & Rollback State Machine (#32):
 * verifies integrity checksum before switching, captures rollback pointer,
 * and allows clean deterministic rollback if post-update health check fails.
 */
export class SafePluginUpdater {
  private state: PluginInstallState;

  public constructor(initial: { version: string; commitSha: string }) {
    this.state = {
      activeVersion: initial.version,
      activeCommitSha: initial.commitSha,
      rollbackVersion: null,
      rollbackCommitSha: null,
    };
  }

  public getState(): PluginInstallState {
    return { ...this.state };
  }

  public applyUpdate(
    release: PluginReleaseManifest,
    options?: { healthCheck?: () => boolean },
  ): { updated: boolean; rolledBack: boolean; reason: string } {
    const actualHash = sha256Hex(release.bundleContent);
    if (actualHash !== release.expectedSha256) {
      return { updated: false, rolledBack: false, reason: "CHECKSUM_MISMATCH" };
    }

    const previous = { ...this.state };
    this.state = {
      activeVersion: release.version,
      activeCommitSha: release.commitSha,
      rollbackVersion: previous.activeVersion,
      rollbackCommitSha: previous.activeCommitSha,
    };

    if (options?.healthCheck && !options.healthCheck()) {
      this.rollback();
      return { updated: false, rolledBack: true, reason: "HEALTH_CHECK_FAILED_ROLLED_BACK" };
    }

    return { updated: true, rolledBack: false, reason: "UPDATED" };
  }

  public rollback(): { rolledBack: boolean; reason: string } {
    if (!this.state.rollbackVersion || !this.state.rollbackCommitSha) {
      return { rolledBack: false, reason: "NO_ROLLBACK_TARGET" };
    }
    this.state = {
      activeVersion: this.state.rollbackVersion,
      activeCommitSha: this.state.rollbackCommitSha,
      rollbackVersion: null,
      rollbackCommitSha: null,
    };
    return { rolledBack: true, reason: "ROLLED_BACK" };
  }
}
