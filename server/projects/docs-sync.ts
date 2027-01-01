import { randomUUID } from "node:crypto";
import { sha256Hex } from "../../shared/hash";
import type { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";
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
