import { describe, expect, it } from "vitest";
import { StudioCredentialVault } from "../auth/vault";
import { StudioDatabase } from "../db/client";
import {
  createDraftDocumentVersion,
  createProject,
  freezeProjectRevision,
} from "../projects/service";
import { createSpace } from "../spaces/service";
import {
  evaluateWorktreeCleanup,
  MultiHostCoordinator,
  registerSchedule,
  upsertWorktreeInventory,
} from "../workspaces/worktrees-and-multihost";
import { ingestObservabilityEvent, recordScheduleRunOutcome } from "./service";

describe("M4: Observability Feedback, Vault Session Isolation, Safe Worktree Cleanup, and Multi-Host Routing", () => {
  it("deduplicates observability alerts by fingerprint and emits read-only pending Decision Brief drafts", () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      createSpace(studioDb, {
        id: "space-1",
        slug: "space-1",
        name: "Prod Space",
        isolationMode: "dedicated_host",
        defaultProfile: "team_governed",
      });
      createProject(studioDb, { id: "proj-1", spaceId: "space-1", title: "Service" });
      createDraftDocumentVersion(studioDb, {
        id: "doc-1",
        spaceId: "space-1",
        projectId: "proj-1",
        kind: "overview",
        content: "Service spec",
      });
      freezeProjectRevision(studioDb, {
        revisionId: "rev-1",
        spaceId: "space-1",
        projectId: "proj-1",
        revisionKind: "initial",
        taskTree: [
          {
            id: "ms-1",
            seq: 1,
            title: "M1",
            dependsOnMilestoneIds: [],
            acceptanceCriteria: ["Healthy"],
            issues: [{ id: "iss-1", title: "API", dependsOnIssueIds: [] }],
          },
        ],
        frozenBy: "user-1",
      });

      const first = ingestObservabilityEvent(studioDb, {
        spaceId: "space-1",
        projectId: "proj-1",
        source: "crash",
        severity: "critical",
        fingerprint: "NullPointer:checkout.ts:42",
        linkedMilestoneId: "ms-1",
        linkedCommitSha: "deadbeef",
        readonlyDiagnosis: "Null dereference when cart empty",
        authorityUserId: "user-1",
      });
      expect(first.deduplicated).toBe(false);
      expect(first.event.occurrenceCount).toBe(1);
      expect(first.event.suggestedDecisionBriefId).toBeTruthy();

      // Repeated alert with same fingerprint increments count without creating duplicate Decision Briefs.
      const second = ingestObservabilityEvent(studioDb, {
        spaceId: "space-1",
        projectId: "proj-1",
        source: "crash",
        severity: "critical",
        fingerprint: "NullPointer:checkout.ts:42",
        linkedMilestoneId: "ms-1",
        linkedCommitSha: "deadbeef",
        readonlyDiagnosis: "Null dereference when cart empty",
      });
      expect(second.deduplicated).toBe(true);
      expect(second.event.occurrenceCount).toBe(2);

      const briefCount = studioDb.db
        .prepare("SELECT COUNT(*) AS c FROM decision_briefs WHERE space_id = 'space-1'")
        .get() as { c: number };
      expect(briefCount.c).toBe(1);

      // Schedule threshold escalation & recovery notification (#12).
      registerSchedule(studioDb, {
        id: "sched-1",
        spaceId: "space-1",
        sourceKind: "studio_script",
        name: "Health probe",
        cronExpr: "*/5 * * * *",
        timezone: "UTC",
        failureThreshold: 2,
      });
      expect(
        recordScheduleRunOutcome(studioDb, { spaceId: "space-1", scheduleId: "sched-1", succeeded: false }),
      ).toEqual({ notification: "none", consecutiveFailures: 1 });
      expect(
        recordScheduleRunOutcome(studioDb, { spaceId: "space-1", scheduleId: "sched-1", succeeded: false }),
      ).toEqual({ notification: "escalate", consecutiveFailures: 2 });
      expect(
        recordScheduleRunOutcome(studioDb, { spaceId: "space-1", scheduleId: "sched-1", succeeded: false }),
      ).toEqual({ notification: "none", consecutiveFailures: 3 });
      expect(
        recordScheduleRunOutcome(studioDb, { spaceId: "space-1", scheduleId: "sched-1", succeeded: true }),
      ).toEqual({ notification: "recovered", consecutiveFailures: 0 });
      // Second success does NOT emit duplicate recovery alert.
      expect(
        recordScheduleRunOutcome(studioDb, { spaceId: "space-1", scheduleId: "sched-1", succeeded: true }),
      ).toEqual({ notification: "none", consecutiveFailures: 0 });
    } finally {
      studioDb.close();
    }
  });

  it("enforces Vault invariants: save never authorizes use, lock invalidates prior requests, and one-time read expires", () => {
    const vault = new StudioCredentialVault();
    expect(() =>
      vault.saveEntry({
        id: "cred-1",
        spaceId: "space-1",
        name: "Deploy Token",
        kind: "api_key",
        secretValue: "synthetic-secret-value",
      }),
    ).toThrow(/VAULT_LOCKED/);

    vault.unlock();
    const saved = vault.saveEntry({
      id: "cred-1",
      spaceId: "space-1",
      name: "Deploy Token",
      kind: "api_key",
      secretValue: "synthetic-secret-value",
    });
    expect(saved.authorizedForUse).toBe(false);

    const req = vault.requestUse({
      spaceId: "space-1",
      entryId: "cred-1",
      purpose: "Test deployment",
      oneTimeReadEnabled: true,
    });

    // Unapproved request is rejected.
    expect(
      vault.executeWithCredential({
        spaceId: "space-1",
        requestId: req.requestId,
        consumer: (s) => s.length,
      }),
    ).toEqual({ ok: false, reason: "APPROVAL_REQUIRED" });

    // Approve -> first one-time read succeeds, second is exhausted.
    expect(vault.approveUseRequest({ spaceId: "space-1", requestId: req.requestId })).toBe(true);
    expect(
      vault.executeWithCredential({
        spaceId: "space-1",
        requestId: req.requestId,
        consumer: (s) => s.length,
      }),
    ).toEqual({ ok: true, result: "synthetic-secret-value".length });
    expect(
      vault.executeWithCredential({
        spaceId: "space-1",
        requestId: req.requestId,
        consumer: (s) => s.length,
      }),
    ).toEqual({ ok: false, reason: "ONE_TIME_READ_EXHAUSTED" });

    // Locking the vault invalidates previously approved requests even after re-unlocking.
    const req2 = vault.requestUse({
      spaceId: "space-1",
      entryId: "cred-1",
      purpose: "Second use",
    });
    expect(vault.approveUseRequest({ spaceId: "space-1", requestId: req2.requestId })).toBe(true);
    vault.lock();
    vault.unlock();
    expect(
      vault.executeWithCredential({
        spaceId: "space-1",
        requestId: req2.requestId,
        consumer: (s) => s.length,
      }),
    ).toEqual({ ok: false, reason: "REQUEST_INVALIDATED" });
  });

  it("blocks unsafe worktree cleanup and keeps multi-host same-ID entities separated with offline write blocking", () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      createSpace(studioDb, {
        id: "space-1",
        slug: "space-1",
        name: "Space 1",
        isolationMode: "logical",
        defaultProfile: "solo_autonomous",
      });
      createProject(studioDb, { id: "proj-1", spaceId: "space-1", title: "App" });

      upsertWorktreeInventory(studioDb, {
        id: "wt-dirty",
        spaceId: "space-1",
        projectId: "proj-1",
        repoBindingId: "repo-1",
        hostId: "host-1",
        branchName: "feat/a",
        path: "wt-a",
        diskBytes: 1024,
        dirty: true,
        merged: true,
        activePreview: false,
      });
      expect(evaluateWorktreeCleanup(studioDb, { spaceId: "space-1", worktreeId: "wt-dirty" })).toEqual({
        eligible: false,
        reason: "WORKTREE_DIRTY",
      });

      upsertWorktreeInventory(studioDb, {
        id: "wt-unmerged",
        spaceId: "space-1",
        projectId: "proj-1",
        repoBindingId: "repo-1",
        hostId: "host-1",
        branchName: "feat/b",
        path: "wt-b",
        diskBytes: 1024,
        dirty: false,
        merged: false,
        activePreview: false,
      });
      expect(evaluateWorktreeCleanup(studioDb, { spaceId: "space-1", worktreeId: "wt-unmerged" })).toEqual({
        eligible: false,
        reason: "WORKTREE_UNMERGED",
      });

      upsertWorktreeInventory(studioDb, {
        id: "wt-clean",
        spaceId: "space-1",
        projectId: "proj-1",
        repoBindingId: "repo-1",
        hostId: "host-1",
        branchName: "feat/c",
        path: "wt-c",
        diskBytes: 1024,
        dirty: false,
        merged: true,
        activePreview: false,
      });
      expect(evaluateWorktreeCleanup(studioDb, { spaceId: "space-1", worktreeId: "wt-clean" })).toEqual({
        eligible: true,
        reason: "CLEANUP_ELIGIBLE",
      });

      // Multi-host: identical entity IDs across host-1 and host-2 stay distinct; offline host refuses writes.
      const coordinator = new MultiHostCoordinator();
      coordinator.upsertHostSnapshot({
        hostId: "host-1",
        online: true,
        entities: [{ spaceId: "space-1", entityId: "proj-1", label: "Host 1 Proj" }],
      });
      coordinator.upsertHostSnapshot({
        hostId: "host-2",
        online: false,
        entities: [{ spaceId: "space-1", entityId: "proj-1", label: "Host 2 Proj" }],
      });

      const aggregated = coordinator.listAggregatedEntities();
      expect(aggregated).toHaveLength(2);
      expect(new Set(aggregated.map((a) => a.compositeKey)).size).toBe(2);
      expect(aggregated.find((a) => a.hostId === "host-2")?.stale).toBe(true);

      expect(coordinator.resolveWriteTarget({ authorityHostId: "host-1" })).toEqual({
        allowed: true,
        targetHostId: "host-1",
      });
      expect(coordinator.resolveWriteTarget({ authorityHostId: "host-2" })).toEqual({
        allowed: false,
        reason: "AUTHORITY_HOST_OFFLINE",
      });
    } finally {
      studioDb.close();
    }
  });
});
