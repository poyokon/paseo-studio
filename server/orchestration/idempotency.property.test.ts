import { createHash } from "node:crypto";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../shared/hash";
import {
  buildExternalActionKey,
  computeCandidateManifestHash,
} from "../../shared/studio";
import {
  createAuthorizationGrant,
  evaluateAuthorization,
  revokeAuthorizationGrant,
} from "../auth/grants";
import { StudioDatabase } from "../db/client";
import { recordTrustedVerificationArtifact } from "../qa/runner";
import {
  approveDecisionBrief,
  checkDeliveryPreconditions,
  claimExecutionRun,
  transitionExecutionRun,
} from "./idempotency";

function seedSpaceAndProject(studioDb: StudioDatabase, options?: { manifest?: Record<string, string> }) {
  const now = "2027-01-01T00:00:00.000Z";
  const manifest = options?.manifest ?? { "repo-core": "aaa111", "repo-web": "bbb222" };
  const manifestHash = computeCandidateManifestHash(manifest);

  studioDb.db
    .prepare(
      `INSERT INTO spaces (id, slug, name, authority_host_id, isolation_mode, default_profile, created_at)
       VALUES ('space-alpha', 'space-alpha', 'Alpha', 'host-1', 'logical', 'solo_autonomous', ?)`,
    )
    .run(now);

  studioDb.db
    .prepare(
      `INSERT INTO projects (id, space_id, title, mode, phase, latest_revision_id, execution_baseline_revision_id, created_at)
       VALUES ('proj-1', 'space-alpha', 'Studio Core', 'project', 'executing', 'rev-1', 'rev-1', ?)`,
    )
    .run(now);

  studioDb.db
    .prepare(
      `INSERT INTO milestones
        (id, space_id, project_id, seq, title, execution_baseline_revision_id, status, preview_manifest_hash, last_progress_at)
       VALUES ('ms-1', 'space-alpha', 'proj-1', 1, 'Milestone 1', 'rev-1', 'awaiting_decision', ?, ?)`,
    )
    .run(manifestHash, now);

  studioDb.db
    .prepare(
      `INSERT INTO decision_briefs
        (id, space_id, project_id, milestone_id, execution_baseline_revision_id, candidate_manifest_hash, trigger, authority_user_id, status, payload_json, created_at)
       VALUES ('brief-1', 'space-alpha', 'proj-1', 'ms-1', 'rev-1', ?, 'milestone_delivery', 'user-1', 'pending', '{}', ?)`,
    )
    .run(manifestHash, now);

  return { manifest, manifestHash };
}

describe("Property tests: pure SHA-256, multi-repo manifest hash, and target-scoped external keys", () => {
  it("matches node:crypto SHA-256 across arbitrary unicode inputs", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), (input) => {
        const expected = createHash("sha256").update(input, "utf8").digest("hex");
        expect(sha256Hex(input)).toBe(expected);
      }),
      { numRuns: 200 },
    );
  });

  it("produces order-independent manifest hashes and always changes when any bound repo commit changes", () => {
    const repoNameArb = fc.stringMatching(/^[a-z][a-z0-9-]{1,12}$/);
    const shaArb = fc.stringMatching(/^[0-9a-f]{7,12}$/);

    fc.assert(
      fc.property(
        fc.dictionary(repoNameArb, shaArb, { minKeys: 2, maxKeys: 5 }),
        shaArb,
        (manifest, altSha) => {
          const keys = Object.keys(manifest);
          const reversedEntries = [...keys].reverse().map((k) => [k, manifest[k] ?? ""] as const);
          const reversedManifest = Object.fromEntries(reversedEntries);

          const h1 = computeCandidateManifestHash(manifest);
          const h2 = computeCandidateManifestHash(reversedManifest);
          expect(h1).toBe(h2);

          const secondaryKey = keys[1] ?? keys[0]!;
          if (manifest[secondaryKey] !== altSha) {
            const mutated = { ...manifest, [secondaryKey]: altSha };
            expect(computeCandidateManifestHash(mutated)).not.toBe(h1);
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it("keeps externalActionKey distinct per targetKey and identical across retries of the same target", () => {
    const idArb = fc.stringMatching(/^[a-z0-9_-]{2,16}$/);
    fc.assert(
      fc.property(idArb, idArb, idArb, (targetA, targetB, manifestHash) => {
        fc.pre(targetA !== targetB);
        const keyA1 = buildExternalActionKey({
          spaceId: "space-alpha",
          executionBaselineRevisionId: "rev-1",
          milestoneId: "ms-1",
          actionType: "create_pr",
          targetKey: targetA,
          candidateManifestHash: manifestHash,
        });
        const keyA2 = buildExternalActionKey({
          spaceId: "space-alpha",
          executionBaselineRevisionId: "rev-1",
          milestoneId: "ms-1",
          actionType: "create_pr",
          targetKey: targetA,
          candidateManifestHash: manifestHash,
        });
        const keyB = buildExternalActionKey({
          spaceId: "space-alpha",
          executionBaselineRevisionId: "rev-1",
          milestoneId: "ms-1",
          actionType: "create_pr",
          targetKey: targetB,
          candidateManifestHash: manifestHash,
        });
        expect(keyA1).toBe(keyA2);
        expect(keyA1).not.toBe(keyB);
      }),
      { numRuns: 150 },
    );
  });
});

describe("Fail-closed authorization, fencing tokens, external_unknown blocking, and two-phase approval/delivery", () => {
  it("denies fail-closed on revoked grants, expired grants, throwing hooks, and timed-out hooks", async () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      seedSpaceAndProject(studioDb);
      createAuthorizationGrant(studioDb, {
        id: "grant-1",
        spaceId: "space-alpha",
        principalId: "user-1",
        resourceRef: "proj-1",
        actions: ["deliver"],
        authVersion: 2,
        expiresAt: "2027-01-02T00:00:00.000Z",
      });

      const ok = await evaluateAuthorization(studioDb, {
        spaceId: "space-alpha",
        principalId: "user-1",
        resourceRef: "proj-1",
        action: "deliver",
        nowIso: "2027-01-01T12:00:00.000Z",
      });
      expect(ok.allowed).toBe(true);

      const expired = await evaluateAuthorization(studioDb, {
        spaceId: "space-alpha",
        principalId: "user-1",
        resourceRef: "proj-1",
        action: "deliver",
        nowIso: "2027-01-03T00:00:00.000Z",
      });
      expect(expired.allowed).toBe(false);

      const hookThrow = await evaluateAuthorization(studioDb, {
        spaceId: "space-alpha",
        principalId: "user-1",
        resourceRef: "proj-1",
        action: "deliver",
        nowIso: "2027-01-01T12:00:00.000Z",
        decisionHook: () => {
          throw new Error("host hook crashed");
        },
      });
      expect(hookThrow.allowed).toBe(false);
      expect(hookThrow.reason).toBe("DECISION_HOOK_ERROR");

      const hookTimeout = await evaluateAuthorization(studioDb, {
        spaceId: "space-alpha",
        principalId: "user-1",
        resourceRef: "proj-1",
        action: "deliver",
        nowIso: "2027-01-01T12:00:00.000Z",
        hookTimeoutMs: 25,
        decisionHook: () => new Promise<boolean>(() => undefined),
      });
      expect(hookTimeout.allowed).toBe(false);
      expect(hookTimeout.reason).toBe("DECISION_HOOK_TIMEOUT");

      expect(
        revokeAuthorizationGrant(studioDb, { spaceId: "space-alpha", grantId: "grant-1" }),
      ).toBe(true);
      const afterRevoke = await evaluateAuthorization(studioDb, {
        spaceId: "space-alpha",
        principalId: "user-1",
        resourceRef: "proj-1",
        action: "deliver",
        nowIso: "2027-01-01T12:00:00.000Z",
      });
      expect(afterRevoke.allowed).toBe(false);
    } finally {
      studioDb.close();
    }
  });

  it("blocks next attempt when prior attempt is external_unknown and rejects stale fencing tokens", () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      const { manifest } = seedSpaceAndProject(studioDb);

      const first = claimExecutionRun(studioDb, {
        id: "run-1",
        spaceId: "space-alpha",
        projectId: "proj-1",
        milestoneId: "ms-1",
        executionBaselineRevisionId: "rev-1",
        stage: "delivery",
        targetKey: "repo-core",
        attemptNo: 1,
        requestId: "req-1",
        externalActionType: "create_pr",
        commitShaByRepo: manifest,
      });
      expect(first.outcome).toBe("claimed");
      if (first.outcome !== "claimed") throw new Error("expected claimed");
      expect(first.run.fencingToken).toBe(1);

      // Duplicate requestId or business key returns deduplicated instead of double-claiming.
      const dup = claimExecutionRun(studioDb, {
        id: "run-dup",
        spaceId: "space-alpha",
        projectId: "proj-1",
        milestoneId: "ms-1",
        executionBaselineRevisionId: "rev-1",
        stage: "delivery",
        targetKey: "repo-core",
        attemptNo: 1,
        requestId: "req-2",
        externalActionType: "create_pr",
        commitShaByRepo: manifest,
      });
      expect(dup.outcome).toBe("deduplicated");

      // Stale fencing token cannot update state.
      const stale = transitionExecutionRun(studioDb, {
        spaceId: "space-alpha",
        runId: "run-1",
        expectedFencingToken: 99,
        nextStatus: "completed",
      });
      expect(stale).toEqual({ updated: false, reason: "STALE_FENCING_TOKEN" });

      // Mark run-1 as external_unknown -> attempt 2 MUST be blocked.
      const unknown = transitionExecutionRun(studioDb, {
        spaceId: "space-alpha",
        runId: "run-1",
        expectedFencingToken: 1,
        nextStatus: "external_unknown",
      });
      expect(unknown.updated).toBe(true);

      const blocked = claimExecutionRun(studioDb, {
        id: "run-2",
        spaceId: "space-alpha",
        projectId: "proj-1",
        milestoneId: "ms-1",
        executionBaselineRevisionId: "rev-1",
        stage: "delivery",
        targetKey: "repo-core",
        attemptNo: 2,
        requestId: "req-3",
        externalActionType: "create_pr",
        commitShaByRepo: manifest,
      });
      expect(blocked).toEqual({ outcome: "blocked_external_unknown", previousRunId: "run-1" });
    } finally {
      studioDb.close();
    }
  });

  it("separates pending->decided approval from decided+ship delivery and tolerates editorial revisions", async () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      const { manifest, manifestHash } = seedSpaceAndProject(studioDb);
      createAuthorizationGrant(studioDb, {
        id: "grant-deliver",
        spaceId: "space-alpha",
        principalId: "user-1",
        resourceRef: "proj-1",
        actions: ["deliver"],
        authVersion: 1,
        expiresAt: "2027-01-05T00:00:00.000Z",
      });

      const claimed = claimExecutionRun(studioDb, {
        id: "run-deliver",
        spaceId: "space-alpha",
        projectId: "proj-1",
        milestoneId: "ms-1",
        executionBaselineRevisionId: "rev-1",
        stage: "delivery",
        targetKey: "repo-core",
        attemptNo: 1,
        requestId: "req-deliver",
        externalActionType: "merge",
        commitShaByRepo: manifest,
      });
      expect(claimed.outcome).toBe("claimed");

      // Record trusted verification evidence via isolated runner.
      const artifact = recordTrustedVerificationArtifact(studioDb, {
        id: "art-1",
        spaceId: "space-alpha",
        runId: "run-deliver",
        executionBaselineRevisionId: "rev-1",
        commitShaByRepo: manifest,
        kind: "integration_test",
        outcome: "passed",
        exitCode: 0,
        executedTestCount: 12,
        assertionDelta: 2,
        durationMs: 420,
        rawLogHash: sha256Hex("all green"),
        evidenceSummary: "12 integration tests passed",
      });
      expect(artifact.candidateManifestHash).toBe(manifestHash);

      // Delivery BEFORE approval (while pending) must be rejected.
      const beforeApprove = await checkDeliveryPreconditions(studioDb, {
        spaceId: "space-alpha",
        briefId: "brief-1",
        runId: "run-deliver",
        expectedFencingToken: 1,
        expectedCandidateManifestHash: manifestHash,
        principalId: "user-1",
        resourceRef: "proj-1",
        nowIso: "2027-01-01T12:00:00.000Z",
      });
      expect(beforeApprove).toEqual({ eligible: false, reason: "BRIEF_NOT_DECIDED" });

      // Editorial revision updates latest_revision_id ONLY; execution_baseline_revision_id stays rev-1.
      studioDb.db
        .prepare("UPDATE projects SET latest_revision_id = 'rev-1-typo' WHERE space_id = 'space-alpha' AND id = 'proj-1'")
        .run();

      // Secondary repo drift must be rejected by previewManifestHash.
      const driftedHash = computeCandidateManifestHash({ "repo-core": "aaa111", "repo-web": "ccc333" });
      const badManifest = approveDecisionBrief(studioDb, {
        spaceId: "space-alpha",
        briefId: "brief-1",
        expectedBaselineRevisionId: "rev-1",
        expectedPreviewManifestHash: driftedHash,
        verdict: "ship",
        decidedBy: "user-1",
      });
      expect(badManifest).toEqual({ approved: false, reason: "PREVIEW_MANIFEST_MISMATCH" });

      // Valid approval succeeds once despite editorial display revision change.
      const approved = approveDecisionBrief(studioDb, {
        spaceId: "space-alpha",
        briefId: "brief-1",
        expectedBaselineRevisionId: "rev-1",
        expectedPreviewManifestHash: manifestHash,
        verdict: "ship",
        decidedBy: "user-1",
      });
      expect(approved).toEqual({ approved: true, reason: "DECIDED" });

      // Double-click approval on already-decided brief is rejected.
      const doubleClick = approveDecisionBrief(studioDb, {
        spaceId: "space-alpha",
        briefId: "brief-1",
        expectedBaselineRevisionId: "rev-1",
        expectedPreviewManifestHash: manifestHash,
        verdict: "ship",
        decidedBy: "user-1",
      });
      expect(doubleClick).toEqual({ approved: false, reason: "BRIEF_NOT_PENDING" });

      // Delivery AFTER decided + ship passes all checks.
      const eligible = await checkDeliveryPreconditions(studioDb, {
        spaceId: "space-alpha",
        briefId: "brief-1",
        runId: "run-deliver",
        expectedFencingToken: 1,
        expectedCandidateManifestHash: manifestHash,
        principalId: "user-1",
        resourceRef: "proj-1",
        nowIso: "2027-01-01T12:00:00.000Z",
      });
      expect(eligible).toEqual({ eligible: true, reason: "READY_TO_DELIVER" });

      // Normative baseline change invalidates delivery even after approval.
      studioDb.db
        .prepare("UPDATE projects SET execution_baseline_revision_id = 'rev-2' WHERE space_id = 'space-alpha' AND id = 'proj-1'")
        .run();
      const afterNormative = await checkDeliveryPreconditions(studioDb, {
        spaceId: "space-alpha",
        briefId: "brief-1",
        runId: "run-deliver",
        expectedFencingToken: 1,
        expectedCandidateManifestHash: manifestHash,
        principalId: "user-1",
        resourceRef: "proj-1",
        nowIso: "2027-01-01T12:00:00.000Z",
      });
      expect(afterNormative).toEqual({ eligible: false, reason: "BASELINE_DRIFTED" });
    } finally {
      studioDb.close();
    }
  });
});
