import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { computeCandidateManifestHash } from "../../shared/studio";
import { createAuthorizationGrant } from "../auth/grants";
import { StudioDatabase } from "../db/client";
import {
  approveDecisionBrief,
  checkDeliveryPreconditions,
  claimExecutionRun,
} from "../orchestration/idempotency";
import { createSpace } from "../spaces/service";
import { recordPreFreezeCrossCheck } from "./cross-check";
import { exportDocumentToRepo, listDraftProposals } from "./docs-sync";
import {
  createDraftDocumentVersion,
  createProject,
  freezeProjectRevision,
  listLatestProjectDocuments,
  listProjectRevisions,
  type MilestonePlanInput,
  validateTaskTree,
} from "./service";

function makeSampleTaskTree(): MilestonePlanInput[] {
  return [
    {
      id: "ms-1",
      seq: 1,
      title: "Foundation",
      dependsOnMilestoneIds: [],
      acceptanceCriteria: ["Schema migrates cleanly"],
      issues: [
        { id: "iss-1", title: "DB schema", dependsOnIssueIds: [] },
        { id: "iss-2", title: "API handlers", dependsOnIssueIds: ["iss-1"] },
      ],
    },
    {
      id: "ms-2",
      seq: 2,
      title: "UI Integration",
      dependsOnMilestoneIds: ["ms-1"],
      acceptanceCriteria: ["Workbench renders"],
      issues: [{ id: "iss-3", title: "Screen view", dependsOnIssueIds: [] }],
    },
  ];
}

describe("M2: Plan & Design room, atomic ProjectRevision freeze, docs drift protection, and dual-agent cross-check", () => {
  it("rejects cyclic Milestone/Issue DAGs and validates pre-freeze dual-agent cross-check", () => {
    expect(() =>
      validateTaskTree([
        {
          id: "ms-a",
          seq: 1,
          title: "A",
          dependsOnMilestoneIds: ["ms-b"],
          acceptanceCriteria: ["done"],
          issues: [{ id: "i1", title: "i1", dependsOnIssueIds: [] }],
        },
        {
          id: "ms-b",
          seq: 2,
          title: "B",
          dependsOnMilestoneIds: ["ms-a"],
          acceptanceCriteria: ["done"],
          issues: [{ id: "i2", title: "i2", dependsOnIssueIds: [] }],
        },
      ]),
    ).toThrow(/CYCLIC_MILESTONE_DEPENDENCY/);

    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      createSpace(studioDb, {
        id: "space-1",
        slug: "space-1",
        name: "Space 1",
        isolationMode: "logical",
        defaultProfile: "solo_autonomous",
      });
      createProject(studioDb, { id: "proj-1", spaceId: "space-1", title: "Studio" });
      createDraftDocumentVersion(studioDb, {
        id: "doc-arch",
        spaceId: "space-1",
        projectId: "proj-1",
        kind: "architecture",
        content: "# Architecture v1",
      });

      const sameModelCheck = recordPreFreezeCrossCheck(studioDb, {
        id: "cc-1",
        spaceId: "space-1",
        projectId: "proj-1",
        authorityUserId: "user-1",
        targetOutcome: "Freeze v1",
        reviewerA: {
          role: "architect",
          model: "gpt-6.3-astra",
          costAndTradeoffs: ["Single writer"],
          findings: [],
        },
        reviewerB: {
          role: "qa",
          model: "gpt-6.3-astra",
          costAndTradeoffs: ["No mobile E2E"],
          findings: [],
        },
      });
      expect(sameModelCheck.dualModelVerified).toBe(false);
      expect(sameModelCheck.verdict).toBe("ready_to_freeze");

      const dualModelBlocker = recordPreFreezeCrossCheck(studioDb, {
        id: "cc-2",
        spaceId: "space-1",
        projectId: "proj-1",
        authorityUserId: "user-1",
        targetOutcome: "Freeze v1",
        reviewerA: {
          role: "architect",
          model: "gpt-6.3-astra",
          costAndTradeoffs: ["Single writer"],
          findings: [
            {
              id: "f-1",
              severity: "blocker",
              summary: "Missing optimistic lock",
              impactTarget: "DecisionBrief",
              recommendedAction: "fix_now",
            },
          ],
        },
        reviewerB: {
          role: "qa",
          model: "gemini-4-neon",
          costAndTradeoffs: [],
          findings: [],
        },
      });
      expect(dualModelBlocker.dualModelVerified).toBe(true);
      expect(dualModelBlocker.verdict).toBe("needs_revision");
      expect(dualModelBlocker.fourLayerBriefPayload.verdictAndActions.recommendedVerdict).toBe("fix_now");
    } finally {
      studioDb.close();
    }
  });

  it("enforces space-authoritative one-way export, blocks private specs, and converts repo drift to draft proposals without phantom unfreezing", () => {
    const repoDir = mkdtempSync(join(tmpdir(), "paseo-studio-docs-"));
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "pipe" });
      execFileSync("git", ["-C", repoDir, "config", "user.name", "test-user"], { stdio: "pipe" });
      execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"], { stdio: "pipe" });
      writeFileSync(join(repoDir, "README.md"), "# Seed\n", "utf8");
      execFileSync("git", ["-C", repoDir, "add", "README.md"], { stdio: "pipe" });
      execFileSync("git", ["-C", repoDir, "commit", "-m", "chore: seed"], { stdio: "pipe" });

      createSpace(studioDb, {
        id: "space-1",
        slug: "space-1",
        name: "Space 1",
        isolationMode: "logical",
        defaultProfile: "solo_autonomous",
      });
      createProject(studioDb, {
        id: "proj-1",
        spaceId: "space-1",
        title: "Studio",
        repoBindings: [
          {
            id: "repo-main",
            repoSlug: "org/sample-repo",
            localPath: repoDir,
            deliveryAdapter: "github_pr",
            exportDocsEnabled: true,
            exportDocsPath: "docs/arch.md",
          },
        ],
      });
      const doc = createDraftDocumentVersion(studioDb, {
        id: "doc-arch",
        spaceId: "space-1",
        projectId: "proj-1",
        kind: "architecture",
        content: "# Frozen Architecture\n",
      });

      freezeProjectRevision(studioDb, {
        revisionId: "rev-1",
        spaceId: "space-1",
        projectId: "proj-1",
        revisionKind: "initial",
        taskTree: makeSampleTaskTree(),
        frozenBy: "user-1",
      });

      // Private specs are blocked from export by default.
      const privateBlocked = exportDocumentToRepo(studioDb, {
        spaceId: "space-1",
        projectId: "proj-1",
        docId: doc.id,
        docVersion: 1,
        repoBindingId: "repo-main",
        targetRelativePath: "docs/arch.md",
      });
      expect(privateBlocked).toEqual({ exported: false, reason: "PRIVATE_SPEC_EXPORT_DENIED" });

      // Explicit public export writes file cleanly.
      const exported = exportDocumentToRepo(studioDb, {
        spaceId: "space-1",
        projectId: "proj-1",
        docId: doc.id,
        docVersion: 1,
        repoBindingId: "repo-main",
        targetRelativePath: "docs/arch.md",
        isPrivateSpec: false,
      });
      expect(exported.exported).toBe(true);
      expect(readFileSync(join(repoDir, "docs/arch.md"), "utf8")).toBe("# Frozen Architecture\n");

      // External actor or agent edits docs/arch.md in repo -> next export MUST refuse overwrite & create draft proposal.
      writeFileSync(join(repoDir, "docs/arch.md"), "# External Unapproved Edit\n", "utf8");
      const driftResult = exportDocumentToRepo(studioDb, {
        spaceId: "space-1",
        projectId: "proj-1",
        docId: doc.id,
        docVersion: 1,
        repoBindingId: "repo-main",
        targetRelativePath: "docs/arch.md",
        isPrivateSpec: false,
      });
      expect(driftResult.exported).toBe(false);
      if (!driftResult.exported) {
        expect(driftResult.reason).toBe("REPO_DRIFT_DETECTED");
        expect(driftResult.proposalId).toBeTruthy();
      }
      // File on disk was NOT clobbered, frozen DB doc stayed frozen, and proposal was queued.
      expect(readFileSync(join(repoDir, "docs/arch.md"), "utf8")).toBe("# External Unapproved Edit\n");
      const docs = listLatestProjectDocuments(studioDb, { spaceId: "space-1", projectId: "proj-1" });
      expect(docs[0]?.status).toBe("frozen");
      expect(listDraftProposals(studioDb, { spaceId: "space-1", projectId: "proj-1" })).toHaveLength(1);
    } finally {
      studioDb.close();
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("fast-check stateful model test: editorial revisions never break pending approval while normative revisions always pause/abort/supersede", async () => {
    const opArb = fc.array(
      fc.constantFrom("editorial", "normative", "approve", "deliver") as fc.Arbitrary<
        "editorial" | "normative" | "approve" | "deliver"
      >,
      { minLength: 3, maxLength: 8 },
    );

    await fc.assert(
      fc.asyncProperty(opArb, async (ops) => {
        const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
        try {
          createSpace(studioDb, {
            id: "space-1",
            slug: "space-1",
            name: "Space 1",
            isolationMode: "logical",
            defaultProfile: "solo_autonomous",
          });
          createAuthorizationGrant(studioDb, {
            id: "grant-1",
            spaceId: "space-1",
            principalId: "user-1",
            resourceRef: "proj-1",
            actions: ["deliver"],
            authVersion: 1,
            expiresAt: "2027-02-01T00:00:00.000Z",
          });
          createProject(studioDb, { id: "proj-1", spaceId: "space-1", title: "Model Test" });
          createDraftDocumentVersion(studioDb, {
            id: "doc-1",
            spaceId: "space-1",
            projectId: "proj-1",
            kind: "overview",
            content: "v1",
          });

          const taskTree = makeSampleTaskTree();
          freezeProjectRevision(studioDb, {
            revisionId: "rev-1",
            spaceId: "space-1",
            projectId: "proj-1",
            revisionKind: "initial",
            taskTree,
            frozenBy: "user-1",
          });

          const manifest = { "repo-core": "abc1234", "repo-ui": "def5678" };
          const manifestHash = computeCandidateManifestHash(manifest);
          studioDb.db
            .prepare(
              `UPDATE milestones
               SET status = 'awaiting_decision', preview_manifest_hash = ?
               WHERE space_id = 'space-1' AND id = 'ms-1'`,
            )
            .run(manifestHash);

          const claimed = claimExecutionRun(studioDb, {
            id: "run-1",
            spaceId: "space-1",
            projectId: "proj-1",
            milestoneId: "ms-1",
            executionBaselineRevisionId: "rev-1",
            stage: "delivery",
            targetKey: "repo-core",
            attemptNo: 1,
            requestId: "req-1",
            externalActionType: "merge",
            commitShaByRepo: manifest,
          });
          expect(claimed.outcome).toBe("claimed");

          studioDb.db
            .prepare(
              `INSERT INTO decision_briefs (
                id, space_id, project_id, milestone_id, execution_baseline_revision_id,
                candidate_manifest_hash, trigger, authority_user_id, status, payload_json, created_at
              ) VALUES ('brief-1', 'space-1', 'proj-1', 'ms-1', 'rev-1', ?, 'milestone_delivery', 'user-1', 'pending', '{}', '2027-01-01T00:00:00.000Z')`,
            )
            .run(manifestHash);

          let normativeOccurred = false;
          let approved = false;
          let revCounter = 1;

          for (const op of ops) {
            if (op === "editorial") {
              revCounter += 1;
              createDraftDocumentVersion(studioDb, {
                id: "doc-1",
                spaceId: "space-1",
                projectId: "proj-1",
                kind: "overview",
                content: `typo fix ${revCounter}`,
              });
              const res = freezeProjectRevision(studioDb, {
                revisionId: `rev-${revCounter}`,
                spaceId: "space-1",
                projectId: "proj-1",
                revisionKind: "editorial",
                taskTree,
                frozenBy: "user-1",
              });
              expect(res.executionBaselineChanged).toBe(false);
              expect(res.pausedMilestoneIds).toEqual([]);
              expect(res.abortedRunIds).toEqual([]);
              expect(res.supersededBriefIds).toEqual([]);
            } else if (op === "normative") {
              revCounter += 1;
              createDraftDocumentVersion(studioDb, {
                id: "doc-1",
                spaceId: "space-1",
                projectId: "proj-1",
                kind: "overview",
                content: `breaking contract ${revCounter}`,
              });
              const res = freezeProjectRevision(studioDb, {
                revisionId: `rev-${revCounter}`,
                spaceId: "space-1",
                projectId: "proj-1",
                revisionKind: "normative",
                taskTree,
                frozenBy: "user-1",
              });
              expect(res.executionBaselineChanged).toBe(true);
              normativeOccurred = true;
            } else if (op === "approve") {
              const res = approveDecisionBrief(studioDb, {
                spaceId: "space-1",
                briefId: "brief-1",
                expectedBaselineRevisionId: "rev-1",
                expectedPreviewManifestHash: manifestHash,
                verdict: "ship",
                decidedBy: "user-1",
              });
              if (!normativeOccurred && !approved) {
                expect(res.approved).toBe(true);
                approved = true;
              } else {
                expect(res.approved).toBe(false);
              }
            } else if (op === "deliver") {
              const res = await checkDeliveryPreconditions(studioDb, {
                spaceId: "space-1",
                briefId: "brief-1",
                runId: "run-1",
                expectedFencingToken: 1,
                expectedCandidateManifestHash: manifestHash,
                principalId: "user-1",
                resourceRef: "proj-1",
                nowIso: "2027-01-01T12:00:00.000Z",
              });
              if (approved && !normativeOccurred) {
                expect(res.eligible).toBe(true);
              } else {
                expect(res.eligible).toBe(false);
              }
            }
          }

          expect(listProjectRevisions(studioDb, { spaceId: "space-1", projectId: "proj-1" }).length).toBe(
            revCounter,
          );
        } finally {
          studioDb.close();
        }
      }),
      { numRuns: 40 },
    );
  });
});
