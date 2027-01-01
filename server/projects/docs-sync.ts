import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { sha256Hex } from "../../shared/hash";
import type { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";
import { resolvePathWithinRoot } from "../workspaces/selector";
import { createDraftDocumentVersion, type ProjectDocKind } from "./service";

export interface DraftProposalRecord {
  id: string;
  spaceId: string;
  projectId: string;
  docKind: ProjectDocKind;
  source: "repo_drift" | "design_learning" | "human";
  sourceRef: string;
  proposedContent: string;
  proposedContentHash: string;
  status: "pending" | "accepted" | "rejected";
  createdAt: string;
}

export type ExportDocumentResult =
  | { exported: true; targetPath: string; contentHash: string; gitBaseSha: string | null }
  | { exported: false; reason: string; proposalId?: string };

function readGitHeadSha(repoDir: string): string | null {
  const res = spawnSync("git", ["-C", repoDir, "rev-parse", "--verify", "--quiet", "HEAD"], {
    encoding: "utf8",
  });
  if (res.status !== 0) return null;
  const sha = (res.stdout ?? "").trim();
  return sha.length > 0 ? sha : null;
}

function createDraftProposal(
  studioDb: StudioDatabase,
  input: {
    spaceId: string;
    projectId: string;
    docKind: ProjectDocKind;
    source: "repo_drift" | "design_learning" | "human";
    sourceRef: string;
    proposedContent: string;
  },
): string {
  const proposalId = `prop_${randomUUID()}`;
  const hash = sha256Hex(input.proposedContent);
  const now = new Date().toISOString();
  studioDb.db
    .prepare(
      `INSERT INTO project_doc_draft_proposals (
        id, space_id, project_id, doc_kind, source, source_ref,
        proposed_content, proposed_content_hash, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    )
    .run(
      proposalId,
      input.spaceId,
      input.projectId,
      input.docKind,
      input.source,
      input.sourceRef,
      input.proposedContent,
      hash,
      now,
    );
  return proposalId;
}

/**
 * Space-authoritative one-way document export (ADR-010):
 * - Private specifications are blocked from export by default.
 * - All filesystem / Git checks execute OUTSIDE SQLite transactions.
 * - If the repository target file drifted since `last_exported_content_hash` or `expected_git_base_sha`,
 *   export refuses to overwrite and creates a pending draft proposal instead (no phantom unfreezing).
 */
export function exportDocumentToRepo(
  studioDb: StudioDatabase,
  input: {
    spaceId: string;
    projectId: string;
    docId: string;
    docVersion: number;
    repoBindingId: string;
    targetRelativePath: string;
    isPrivateSpec?: boolean;
  },
): ExportDocumentResult {
  assertSpaceOperational(studioDb, input.spaceId);

  if (input.isPrivateSpec !== false) {
    return { exported: false, reason: "PRIVATE_SPEC_EXPORT_DENIED" };
  }

  // Step 1: Read DB state outside any write transaction.
  const binding = studioDb.db
    .prepare(
      `SELECT local_path, export_docs_enabled
       FROM project_repo_bindings
       WHERE space_id = ? AND project_id = ? AND id = ?`,
    )
    .get(input.spaceId, input.projectId, input.repoBindingId) as
    | { local_path: string; export_docs_enabled: number }
    | undefined;

  if (!binding) return { exported: false, reason: "REPO_BINDING_NOT_FOUND" };
  if (binding.export_docs_enabled !== 1) return { exported: false, reason: "REPO_EXPORT_DISABLED" };

  const doc = studioDb.db
    .prepare(
      `SELECT kind, content, content_hash, last_exported_content_hash, expected_git_base_sha
       FROM project_documents
       WHERE space_id = ? AND project_id = ? AND id = ? AND version = ?`,
    )
    .get(input.spaceId, input.projectId, input.docId, input.docVersion) as
    | {
        kind: ProjectDocKind;
        content: string;
        content_hash: string;
        last_exported_content_hash: string | null;
        expected_git_base_sha: string | null;
      }
    | undefined;

  if (!doc) return { exported: false, reason: "DOCUMENT_NOT_FOUND" };

  // Step 2: Filesystem & Git drift inspection strictly outside DB transaction.
  const targetPath = resolvePathWithinRoot(binding.local_path, input.targetRelativePath);
  const currentGitSha = readGitHeadSha(binding.local_path);

  if (existsSync(targetPath)) {
    const existingContent = readFileSync(targetPath, "utf8");
    const existingHash = sha256Hex(existingContent);
    const contentDrifted =
      doc.last_exported_content_hash !== null
        ? existingHash !== doc.last_exported_content_hash
        : existingHash !== doc.content_hash;
    const gitBaseDrifted =
      doc.expected_git_base_sha !== null &&
      currentGitSha !== null &&
      currentGitSha !== doc.expected_git_base_sha;

    if (contentDrifted || gitBaseDrifted) {
      const proposalId = createDraftProposal(studioDb, {
        spaceId: input.spaceId,
        projectId: input.projectId,
        docKind: doc.kind,
        source: "repo_drift",
        sourceRef: `${input.repoBindingId}:${input.targetRelativePath}`,
        proposedContent: existingContent,
      });
      return { exported: false, reason: "REPO_DRIFT_DETECTED", proposalId };
    }
  }

  // Step 3: Write file cleanly outside DB transaction.
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, doc.content, "utf8");

  // Step 4: Record export baseline hash & Git SHA in a short DB write.
  const now = new Date().toISOString();
  studioDb.db
    .prepare(
      `UPDATE project_documents
       SET last_exported_content_hash = ?, expected_git_base_sha = ?, updated_at = ?
       WHERE space_id = ? AND project_id = ? AND id = ? AND version = ?`,
    )
    .run(
      doc.content_hash,
      currentGitSha,
      now,
      input.spaceId,
      input.projectId,
      input.docId,
      input.docVersion,
    );

  return {
    exported: true,
    targetPath,
    contentHash: doc.content_hash,
    gitBaseSha: currentGitSha,
  };
}

export function listDraftProposals(
  studioDb: StudioDatabase,
  params: { spaceId: string; projectId: string },
): DraftProposalRecord[] {
  const rows = studioDb.db
    .prepare(
      `SELECT * FROM project_doc_draft_proposals
       WHERE space_id = ? AND project_id = ?
       ORDER BY created_at DESC`,
    )
    .all(params.spaceId, params.projectId) as Array<{
    id: string;
    space_id: string;
    project_id: string;
    doc_kind: ProjectDocKind;
    source: "repo_drift" | "design_learning" | "human";
    source_ref: string;
    proposed_content: string;
    proposed_content_hash: string;
    status: "pending" | "accepted" | "rejected";
    created_at: string;
  }>;

  return rows.map((row) => ({
    id: row.id,
    spaceId: row.space_id,
    projectId: row.project_id,
    docKind: row.doc_kind,
    source: row.source,
    sourceRef: row.source_ref,
    proposedContent: row.proposed_content,
    proposedContentHash: row.proposed_content_hash,
    status: row.status,
    createdAt: row.created_at,
  }));
}

/**
 * Creates a pending human/co-creation draft proposal without mutating any frozen document.
 */
export function submitCoCreationDraftProposal(
  studioDb: StudioDatabase,
  input: {
    spaceId: string;
    projectId: string;
    docKind: ProjectDocKind;
    sourceRef: string;
    proposedContent: string;
  },
): string {
  assertSpaceOperational(studioDb, input.spaceId);
  return createDraftProposal(studioDb, {
    spaceId: input.spaceId,
    projectId: input.projectId,
    docKind: input.docKind,
    source: "human",
    sourceRef: input.sourceRef,
    proposedContent: input.proposedContent,
  });
}

/**
 * Human review of a pending draft proposal (from repo drift, design learning, or Bot co-creation).
 * Accepting creates a NEW `draft` document version — NEVER mutates a frozen version or self-freezes.
 */
export function reviewDraftProposal(
  studioDb: StudioDatabase,
  input: {
    spaceId: string;
    projectId: string;
    proposalId: string;
    decision: "accept" | "reject";
    targetDocId?: string;
    nowIso?: string;
  },
): {
  reviewed: boolean;
  status: "accepted" | "rejected";
  createdDocId: string | null;
  createdDocVersion: number | null;
} {
  assertSpaceOperational(studioDb, input.spaceId);

  return studioDb.transaction(() => {
    const row = studioDb.db
      .prepare(
        `SELECT id, doc_kind, proposed_content, status
         FROM project_doc_draft_proposals
         WHERE space_id = ? AND project_id = ? AND id = ?`,
      )
      .get(input.spaceId, input.projectId, input.proposalId) as
      | { id: string; doc_kind: ProjectDocKind; proposed_content: string; status: string }
      | undefined;

    if (!row) {
      throw new Error(`DRAFT_PROPOSAL_NOT_FOUND:${input.proposalId}`);
    }
    if (row.status !== "pending") {
      throw new Error(`DRAFT_PROPOSAL_NOT_PENDING:${row.status}`);
    }

    const nextStatus = input.decision === "accept" ? "accepted" : "rejected";
    studioDb.db
      .prepare(
        `UPDATE project_doc_draft_proposals
         SET status = ?
         WHERE space_id = ? AND project_id = ? AND id = ? AND status = 'pending'`,
      )
      .run(nextStatus, input.spaceId, input.projectId, input.proposalId);

    if (input.decision === "reject") {
      return {
        reviewed: true,
        status: "rejected",
        createdDocId: null,
        createdDocVersion: null,
      };
    }

    const docId = input.targetDocId?.trim() || `doc-${row.doc_kind}`;
    const created = createDraftDocumentVersion(studioDb, {
      id: docId,
      spaceId: input.spaceId,
      projectId: input.projectId,
      kind: row.doc_kind,
      content: row.proposed_content,
      nowIso: input.nowIso,
    });

    return {
      reviewed: true,
      status: "accepted",
      createdDocId: created.id,
      createdDocVersion: created.version,
    };
  });
}
