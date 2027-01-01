import { sha256Hex } from "../../shared/hash";
import type { RevisionKind } from "../../shared/studio";
import type { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";

export type ProjectDocKind = "overview" | "architecture" | "adr" | "lint_contract" | "acceptance";
export type DeliveryAdapterKind = "direct_merge" | "github_pr" | "gitea_pr";

export interface RepoBindingInput {
  id: string;
  repoSlug: string;
  localPath: string;
  defaultBranch?: string;
  deliveryAdapter: DeliveryAdapterKind;
  exportDocsEnabled?: boolean;
  exportDocsPath?: string | null;
}

export interface RepoBindingRecord {
  id: string;
  spaceId: string;
  projectId: string;
  repoSlug: string;
  localPath: string;
  defaultBranch: string;
  deliveryAdapter: DeliveryAdapterKind;
  exportDocsEnabled: boolean;
  exportDocsPath: string | null;
  createdAt: string;
}

export interface ProjectDocumentRecord {
  id: string;
  spaceId: string;
  projectId: string;
  kind: ProjectDocKind;
  version: number;
  status: "draft" | "reviewing" | "frozen" | "superseded";
  content: string;
  contentHash: string;
  lastExportedContentHash: string | null;
  expectedGitBaseSha: string | null;
  updatedAt: string;
}

export interface MilestonePlanInput {
  id: string;
  seq: number;
  title: string;
  dependsOnMilestoneIds: string[];
  acceptanceCriteria: string[];
  issues: Array<{
    id: string;
    title: string;
    dependsOnIssueIds: string[];
    maxAttempts?: number;
  }>;
}

export interface ProjectRevisionRecord {
  id: string;
  spaceId: string;
  projectId: string;
  revisionSeq: number;
  revisionKind: RevisionKind;
  docManifest: Array<{ docId: string; kind: ProjectDocKind; version: number; contentHash: string }>;
  taskTree: MilestonePlanInput[];
  policySummary: Record<string, unknown>;
  frozenBy: string;
  frozenAt: string;
}

export interface FreezeRevisionResult {
  revision: ProjectRevisionRecord;
  executionBaselineChanged: boolean;
  pausedMilestoneIds: string[];
  abortedRunIds: string[];
  supersededBriefIds: string[];
}

interface RawRepoBindingRow {
  id: string;
  space_id: string;
  project_id: string;
  repo_slug: string;
  local_path: string;
  default_branch: string;
  delivery_adapter: DeliveryAdapterKind;
  export_docs_enabled: number;
  export_docs_path: string | null;
  created_at: string;
}

interface RawDocRow {
  id: string;
  space_id: string;
  project_id: string;
  kind: ProjectDocKind;
  version: number;
  status: "draft" | "reviewing" | "frozen" | "superseded";
  content: string;
  content_hash: string;
  last_exported_content_hash: string | null;
  expected_git_base_sha: string | null;
  updated_at: string;
}

interface RawRevisionRow {
  id: string;
  space_id: string;
  project_id: string;
  revision_seq: number;
  revision_kind: RevisionKind;
  doc_manifest_json: string;
  task_tree_json: string;
  policy_json: string;
  frozen_by: string;
  frozen_at: string;
}

function mapDoc(row: RawDocRow): ProjectDocumentRecord {
  return {
    id: row.id,
    spaceId: row.space_id,
    projectId: row.project_id,
    kind: row.kind,
    version: row.version,
    status: row.status,
    content: row.content,
    contentHash: row.content_hash,
    lastExportedContentHash: row.last_exported_content_hash,
    expectedGitBaseSha: row.expected_git_base_sha,
    updatedAt: row.updated_at,
  };
}

function mapRevision(row: RawRevisionRow): ProjectRevisionRecord {
  return {
    id: row.id,
    spaceId: row.space_id,
    projectId: row.project_id,
    revisionSeq: row.revision_seq,
    revisionKind: row.revision_kind,
    docManifest: JSON.parse(row.doc_manifest_json) as ProjectRevisionRecord["docManifest"],
    taskTree: JSON.parse(row.task_tree_json) as MilestonePlanInput[],
    policySummary: JSON.parse(row.policy_json) as Record<string, unknown>,
    frozenBy: row.frozen_by,
    frozenAt: row.frozen_at,
  };
}

function assertDagAcyclic(nodes: ReadonlyArray<{ id: string; deps: readonly string[] }>, label: string): void {
  const map = new Map<string, readonly string[]>();
  for (const node of nodes) {
    if (map.has(node.id)) {
      throw new Error(`DUPLICATE_${label}_ID:${node.id}`);
    }
    map.set(node.id, node.deps);
  }

  for (const node of nodes) {
    for (const dep of node.deps) {
      if (!map.has(dep)) {
        throw new Error(`MISSING_${label}_DEPENDENCY:${node.id}->${dep}`);
      }
    }
  }

  const state = new Map<string, "visiting" | "visited">();
  const visit = (id: string) => {
    const cur = state.get(id);
    if (cur === "visiting") {
      throw new Error(`CYCLIC_${label}_DEPENDENCY:${id}`);
    }
    if (cur === "visited") return;
    state.set(id, "visiting");
    for (const dep of map.get(id) ?? []) {
      visit(dep);
    }
    state.set(id, "visited");
  };

  for (const node of nodes) {
    visit(node.id);
  }
}

export function validateTaskTree(milestones: readonly MilestonePlanInput[]): void {
  if (milestones.length === 0) {
    throw new Error("EMPTY_TASK_TREE");
  }
  const seenSeq = new Set<number>();
  for (const ms of milestones) {
    if (seenSeq.has(ms.seq)) {
      throw new Error(`DUPLICATE_MILESTONE_SEQ:${ms.seq}`);
    }
    seenSeq.add(ms.seq);
  }
  assertDagAcyclic(
    milestones.map((m) => ({ id: m.id, deps: m.dependsOnMilestoneIds })),
    "MILESTONE",
  );
  for (const ms of milestones) {
    if (ms.issues.length === 0) {
      throw new Error(`EMPTY_MILESTONE_ISSUES:${ms.id}`);
    }
    assertDagAcyclic(
      ms.issues.map((i) => ({ id: i.id, deps: i.dependsOnIssueIds })),
      "ISSUE",
    );
  }
}

export function createProject(
  studioDb: StudioDatabase,
  input: {
    id: string;
    spaceId: string;
    title: string;
    mode?: "project" | "fast_hotfix";
    repoBindings?: readonly RepoBindingInput[];
    nowIso?: string;
  },
): { id: string; spaceId: string; title: string; mode: "project" | "fast_hotfix"; phase: string } {
  assertSpaceOperational(studioDb, input.spaceId);
  const now = input.nowIso ?? new Date().toISOString();
  const mode = input.mode ?? "project";

  return studioDb.transaction(() => {
    studioDb.db
      .prepare(
        `INSERT INTO projects (id, space_id, title, mode, phase, latest_revision_id, execution_baseline_revision_id, created_at)
         VALUES (?, ?, ?, ?, 'plan_design', NULL, NULL, ?)`,
      )
      .run(input.id, input.spaceId, input.title, mode, now);

    for (const binding of input.repoBindings ?? []) {
      studioDb.db
        .prepare(
          `INSERT INTO project_repo_bindings (
            id, space_id, project_id, repo_slug, local_path, default_branch,
            delivery_adapter, export_docs_enabled, export_docs_path, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          binding.id,
          input.spaceId,
          input.id,
          binding.repoSlug,
          binding.localPath,
          binding.defaultBranch ?? "main",
          binding.deliveryAdapter,
          binding.exportDocsEnabled ? 1 : 0,
          binding.exportDocsPath ?? null,
          now,
        );
    }

    return { id: input.id, spaceId: input.spaceId, title: input.title, mode, phase: "plan_design" };
  });
}

export function listProjectRepoBindings(
  studioDb: StudioDatabase,
  params: { spaceId: string; projectId: string },
): RepoBindingRecord[] {
  const rows = studioDb.db
    .prepare(
      `SELECT * FROM project_repo_bindings
       WHERE space_id = ? AND project_id = ?
       ORDER BY id ASC`,
    )
    .all(params.spaceId, params.projectId) as unknown as RawRepoBindingRow[];

  return rows.map((row) => ({
    id: row.id,
    spaceId: row.space_id,
    projectId: row.project_id,
    repoSlug: row.repo_slug,
    localPath: row.local_path,
    defaultBranch: row.default_branch,
    deliveryAdapter: row.delivery_adapter,
    exportDocsEnabled: row.export_docs_enabled === 1,
    exportDocsPath: row.export_docs_path,
    createdAt: row.created_at,
  }));
}

/**
 * Creates a new draft version of a ProjectDocument without ever mutating an existing frozen row.
 */
export function createDraftDocumentVersion(
  studioDb: StudioDatabase,
  input: {
    id: string;
    spaceId: string;
    projectId: string;
    kind: ProjectDocKind;
    content: string;
    nowIso?: string;
  },
): ProjectDocumentRecord {
  assertSpaceOperational(studioDb, input.spaceId);
  const now = input.nowIso ?? new Date().toISOString();
  const contentHash = sha256Hex(input.content);

  return studioDb.transaction(() => {
    const latest = studioDb.db
      .prepare(
        `SELECT COALESCE(MAX(version), 0) AS max_ver
         FROM project_documents
         WHERE space_id = ? AND id = ?`,
      )
      .get(input.spaceId, input.id) as { max_ver: number };
    const nextVersion = Number(latest.max_ver) + 1;

    studioDb.db
      .prepare(
        `INSERT INTO project_documents (
          id, space_id, project_id, kind, version, status, content, content_hash,
          last_exported_content_hash, expected_git_base_sha, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, NULL, NULL, ?)`,
      )
      .run(
        input.id,
        input.spaceId,
        input.projectId,
        input.kind,
        nextVersion,
        input.content,
        contentHash,
        now,
      );

    const row = studioDb.db
      .prepare("SELECT * FROM project_documents WHERE space_id = ? AND id = ? AND version = ?")
      .get(input.spaceId, input.id, nextVersion) as unknown as RawDocRow;
    return mapDoc(row);
  });
}

export function listLatestProjectDocuments(
  studioDb: StudioDatabase,
  params: { spaceId: string; projectId: string },
): ProjectDocumentRecord[] {
  const rows = studioDb.db
    .prepare(
      `SELECT d.*
       FROM project_documents d
       INNER JOIN (
         SELECT id, MAX(version) AS max_ver
         FROM project_documents
         WHERE space_id = ? AND project_id = ?
         GROUP BY id
       ) latest ON latest.id = d.id AND latest.max_ver = d.version
       WHERE d.space_id = ? AND d.project_id = ?
       ORDER BY d.kind ASC, d.id ASC`,
    )
    .all(params.spaceId, params.projectId, params.spaceId, params.projectId) as unknown as RawDocRow[];

  return rows.map(mapDoc);
}

/**
 * Atomically freezes documents, acyclic task tree, and policy summary into an immutable ProjectRevision.
 * - `initial` / `normative`: advances BOTH `latest_revision_id` and `execution_baseline_revision_id`.
 *   Mid-execution `normative` revisions pause active milestones, abort in-flight runs, and supersede pending briefs.
 * - `editorial`: advances ONLY `latest_revision_id`; keeps `execution_baseline_revision_id` and in-flight execution intact.
 */
export function freezeProjectRevision(
  studioDb: StudioDatabase,
  input: {
    revisionId: string;
    spaceId: string;
    projectId: string;
    revisionKind: RevisionKind;
    taskTree: MilestonePlanInput[];
    policySummary?: Record<string, unknown>;
    frozenBy: string;
    nowIso?: string;
  },
): FreezeRevisionResult {
  const space = assertSpaceOperational(studioDb, input.spaceId);
  if (
    space.authorityPolicy.freezePrincipals.length > 0 &&
    !space.authorityPolicy.freezePrincipals.includes(input.frozenBy)
  ) {
    throw new Error(`FREEZE_AUTHORITY_DENIED:${input.frozenBy}`);
  }

  validateTaskTree(input.taskTree);
  const now = input.nowIso ?? new Date().toISOString();

  return studioDb.transaction(() => {
    const project = studioDb.db
      .prepare(
        `SELECT phase, latest_revision_id, execution_baseline_revision_id
         FROM projects
         WHERE space_id = ? AND id = ?`,
      )
      .get(input.spaceId, input.projectId) as
      | {
          phase: string;
          latest_revision_id: string | null;
          execution_baseline_revision_id: string | null;
        }
      | undefined;

    if (!project) {
      throw new Error(`PROJECT_NOT_FOUND:${input.spaceId}:${input.projectId}`);
    }

    if (input.revisionKind === "initial" && project.execution_baseline_revision_id) {
      throw new Error("INITIAL_BASELINE_ALREADY_EXISTS");
    }

    if (input.revisionKind === "editorial" && !project.execution_baseline_revision_id) {
      throw new Error("EDITORIAL_REQUIRES_EXISTING_BASELINE");
    }

    const latestDocs = listLatestProjectDocuments(studioDb, {
      spaceId: input.spaceId,
      projectId: input.projectId,
    });
    if (latestDocs.length === 0) {
      throw new Error("NO_PROJECT_DOCUMENTS_TO_FREEZE");
    }

    for (const doc of latestDocs) {
      if (doc.status !== "frozen") {
        studioDb.db
          .prepare(
            `UPDATE project_documents
             SET status = 'superseded', updated_at = ?
             WHERE space_id = ? AND id = ? AND version < ? AND status = 'frozen'`,
          )
          .run(now, input.spaceId, doc.id, doc.version);

        studioDb.db
          .prepare(
            `UPDATE project_documents
             SET status = 'frozen', updated_at = ?
             WHERE space_id = ? AND id = ? AND version = ?`,
          )
          .run(now, input.spaceId, doc.id, doc.version);
      }
    }

    const docManifest = latestDocs.map((d) => ({
      docId: d.id,
      kind: d.kind,
      version: d.version,
      contentHash: d.contentHash,
    }));

    const seqRow = studioDb.db
      .prepare(
        `SELECT COALESCE(MAX(revision_seq), 0) AS max_seq
         FROM project_revisions
         WHERE space_id = ? AND project_id = ?`,
      )
      .get(input.spaceId, input.projectId) as { max_seq: number };
    const nextSeq = Number(seqRow.max_seq) + 1;

    studioDb.db
      .prepare(
        `INSERT INTO project_revisions (
          id, space_id, project_id, revision_seq, revision_kind,
          doc_manifest_json, task_tree_json, policy_json, frozen_by, frozen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.revisionId,
        input.spaceId,
        input.projectId,
        nextSeq,
        input.revisionKind,
        JSON.stringify(docManifest),
        JSON.stringify(input.taskTree),
        JSON.stringify(input.policySummary ?? {}),
        input.frozenBy,
        now,
      );

    const executionBaselineChanged = input.revisionKind !== "editorial";
    const pausedMilestoneIds: string[] = [];
    const abortedRunIds: string[] = [];
    const supersededBriefIds: string[] = [];

    if (executionBaselineChanged) {
      studioDb.db
        .prepare(
          `UPDATE projects
           SET latest_revision_id = ?, execution_baseline_revision_id = ?
           WHERE space_id = ? AND id = ?`,
        )
        .run(input.revisionId, input.revisionId, input.spaceId, input.projectId);

      // Materialize Milestones & Issues for initial freeze; handle mid-execution pause/abort + sync for normative revisions.
      if (input.revisionKind === "initial") {
        for (const ms of input.taskTree) {
          studioDb.db
            .prepare(
              `INSERT INTO milestones (
                id, space_id, project_id, seq, title, execution_baseline_revision_id,
                status, integration_branches_json, preview_refs_json, preview_manifest_hash,
                total_rework_count, max_total_rework, last_progress_at
              ) VALUES (?, ?, ?, ?, ?, ?, 'planned', '{}', '{}', NULL, 0, ?, ?)`,
            )
            .run(
              ms.id,
              input.spaceId,
              input.projectId,
              ms.seq,
              ms.title,
              input.revisionId,
              space.quota.maxMilestoneRework,
              now,
            );

          for (const issue of ms.issues) {
            studioDb.db
              .prepare(
                `INSERT INTO issues (
                  id, space_id, project_id, milestone_id, title, execution_baseline_revision_id,
                  status, worktree_refs_json, attempt_count, max_attempts
                ) VALUES (?, ?, ?, ?, ?, ?, 'queued', '{}', 0, ?)`,
              )
              .run(
                issue.id,
                input.spaceId,
                input.projectId,
                ms.id,
                issue.title,
                input.revisionId,
                issue.maxAttempts ?? space.quota.maxIssueAttempts,
              );
          }
        }
      } else {
        // Normative mid-execution change: pause active/verifying/awaiting_decision milestones, abort in-flight runs, supersede pending briefs.
        const activeMilestones = studioDb.db
          .prepare(
            `SELECT id FROM milestones
             WHERE space_id = ? AND project_id = ?
               AND status IN ('active', 'verifying', 'awaiting_decision')`,
          )
          .all(input.spaceId, input.projectId) as Array<{ id: string }>;

        for (const row of activeMilestones) {
          pausedMilestoneIds.push(row.id);
        }
        if (pausedMilestoneIds.length > 0) {
          studioDb.db
            .prepare(
              `UPDATE milestones
               SET status = 'paused', last_progress_at = ?
               WHERE space_id = ? AND project_id = ?
                 AND status IN ('active', 'verifying', 'awaiting_decision')`,
            )
            .run(now, input.spaceId, input.projectId);
        }

        const inFlightRuns = studioDb.db
          .prepare(
            `SELECT id FROM execution_runs
             WHERE space_id = ? AND project_id = ? AND status IN ('queued', 'running')`,
          )
          .all(input.spaceId, input.projectId) as Array<{ id: string }>;
        for (const row of inFlightRuns) {
          abortedRunIds.push(row.id);
        }
        if (abortedRunIds.length > 0) {
          studioDb.db
            .prepare(
              `UPDATE execution_runs
               SET status = 'aborted', ended_at = ?
               WHERE space_id = ? AND project_id = ? AND status IN ('queued', 'running')`,
            )
            .run(now, input.spaceId, input.projectId);
        }

        const pendingBriefs = studioDb.db
          .prepare(
            `SELECT id FROM decision_briefs
             WHERE space_id = ? AND project_id = ? AND status = 'pending'`,
          )
          .all(input.spaceId, input.projectId) as Array<{ id: string }>;
        for (const row of pendingBriefs) {
          supersededBriefIds.push(row.id);
        }
        if (supersededBriefIds.length > 0) {
          studioDb.db
            .prepare(
              `UPDATE decision_briefs
               SET status = 'superseded'
               WHERE space_id = ? AND project_id = ? AND status = 'pending'`,
            )
            .run(input.spaceId, input.projectId);
        }

        // Synchronize undelivered Milestones & Issues onto the new normative execution baseline without cascading deletes.
        for (const ms of input.taskTree) {
          const existingMs = studioDb.db
            .prepare(
              "SELECT status FROM milestones WHERE space_id = ? AND project_id = ? AND id = ?",
            )
            .get(input.spaceId, input.projectId, ms.id) as { status: string } | undefined;

          if (existingMs) {
            if (existingMs.status !== "delivered") {
              studioDb.db
                .prepare(
                  `UPDATE milestones
                   SET title = ?, execution_baseline_revision_id = ?, preview_manifest_hash = NULL, last_progress_at = ?
                   WHERE space_id = ? AND project_id = ? AND id = ?`,
                )
                .run(ms.title, input.revisionId, now, input.spaceId, input.projectId, ms.id);
            }
          } else {
            studioDb.db
              .prepare(
                `INSERT INTO milestones (
                  id, space_id, project_id, seq, title, execution_baseline_revision_id,
                  status, integration_branches_json, preview_refs_json, preview_manifest_hash,
                  total_rework_count, max_total_rework, last_progress_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'planned', '{}', '{}', NULL, 0, ?, ?)`,
              )
              .run(
                ms.id,
                input.spaceId,
                input.projectId,
                ms.seq,
                ms.title,
                input.revisionId,
                space.quota.maxMilestoneRework,
                now,
              );
          }

          for (const issue of ms.issues) {
            const existingIssue = studioDb.db
              .prepare(
                "SELECT status FROM issues WHERE space_id = ? AND project_id = ? AND id = ?",
              )
              .get(input.spaceId, input.projectId, issue.id) as { status: string } | undefined;

            if (existingIssue) {
              if (existingIssue.status !== "merged_to_milestone") {
                studioDb.db
                  .prepare(
                    `UPDATE issues
                     SET title = ?, execution_baseline_revision_id = ?
                     WHERE space_id = ? AND project_id = ? AND id = ?`,
                  )
                  .run(issue.title, input.revisionId, input.spaceId, input.projectId, issue.id);
              }
            } else {
              studioDb.db
                .prepare(
                  `INSERT INTO issues (
                    id, space_id, project_id, milestone_id, title, execution_baseline_revision_id,
                    status, worktree_refs_json, attempt_count, max_attempts
                  ) VALUES (?, ?, ?, ?, ?, ?, 'queued', '{}', 0, ?)`,
                )
                .run(
                  issue.id,
                  input.spaceId,
                  input.projectId,
                  ms.id,
                  issue.title,
                  input.revisionId,
                  issue.maxAttempts ?? space.quota.maxIssueAttempts,
                );
            }
          }
        }
      }
    } else {
      // Pure editorial revision updates ONLY latest_revision_id.
      studioDb.db
        .prepare("UPDATE projects SET latest_revision_id = ? WHERE space_id = ? AND id = ?")
        .run(input.revisionId, input.spaceId, input.projectId);
    }

    const revRow = studioDb.db
      .prepare("SELECT * FROM project_revisions WHERE space_id = ? AND id = ?")
      .get(input.spaceId, input.revisionId) as unknown as RawRevisionRow;

    return {
      revision: mapRevision(revRow),
      executionBaselineChanged,
      pausedMilestoneIds,
      abortedRunIds,
      supersededBriefIds,
    };
  });
}

export function listProjectRevisions(
  studioDb: StudioDatabase,
  params: { spaceId: string; projectId: string },
): ProjectRevisionRecord[] {
  const rows = studioDb.db
    .prepare(
      `SELECT * FROM project_revisions
       WHERE space_id = ? AND project_id = ?
       ORDER BY revision_seq ASC`,
    )
    .all(params.spaceId, params.projectId) as unknown as RawRevisionRow[];
  return rows.map(mapRevision);
}
