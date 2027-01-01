import { randomUUID } from "node:crypto";
import { sha256Hex } from "../../shared/hash";
import type { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";
import { resolvePathWithinRoot } from "../workspaces/selector";
import type { SpaceScope } from "./personal-tools";

export interface DesignAssetRecord {
  id: string;
  spaceScope: SpaceScope;
  title: string;
  kind: "scan" | "image" | "rule";
  rules: string[];
  adoptedProjectId: string | null;
  adoptedProposalId: string | null;
  status: "raw" | "reviewed" | "adopted" | "reverted";
}

export function createDesignAsset(
  studioDb: StudioDatabase,
  input: {
    id: string;
    spaceScope: SpaceScope;
    title: string;
    kind: "scan" | "image" | "rule";
    rules: string[];
  },
): DesignAssetRecord {
  if (input.spaceScope !== "global_personal") {
    assertSpaceOperational(studioDb, input.spaceScope);
  }
  const now = new Date().toISOString();
  studioDb.db
    .prepare(
      `INSERT INTO design_assets (
        id, space_scope, title, kind, rules_json, adopted_project_id, adopted_proposal_id, status, updated_at
      ) VALUES (?, ?, ?, ?, ?, NULL, NULL, 'raw', ?)`,
    )
    .run(input.id, input.spaceScope, input.title, input.kind, JSON.stringify(input.rules), now);

  return {
    id: input.id,
    spaceScope: input.spaceScope,
    title: input.title,
    kind: input.kind,
    rules: input.rules,
    adoptedProjectId: null,
    adoptedProposalId: null,
    status: "raw",
  };
}

/**
 * Design Learning Adoption (#30):
 * Unadopted assets never enter a Project. Explicit adoption injects ONLY a `pending`
 * `design_learning` draft proposal into `project_doc_draft_proposals` — never self-freezes!
 */
export function adoptDesignAssetIntoProject(
  studioDb: StudioDatabase,
  params: { spaceId: string; projectId: string; assetId: string; nowIso?: string },
): { proposalId: string } {
  assertSpaceOperational(studioDb, params.spaceId);
  const now = params.nowIso ?? new Date().toISOString();

  return studioDb.transaction(() => {
    const asset = studioDb.db
      .prepare("SELECT title, rules_json FROM design_assets WHERE id = ? AND space_scope = ?")
      .get(params.assetId, params.spaceId) as { title: string; rules_json: string } | undefined;

    if (!asset) {
      throw new Error(`DESIGN_ASSET_NOT_IN_SPACE:${params.spaceId}:${params.assetId}`);
    }

    const rules = JSON.parse(asset.rules_json) as string[];
    const proposedContent = `# Design Rules: ${asset.title}\n\n${rules.map((r) => `- ${r}`).join("\n")}\n`;
    const proposalId = `prop_design_${randomUUID()}`;

    studioDb.db
      .prepare(
        `INSERT INTO project_doc_draft_proposals (
          id, space_id, project_id, doc_kind, source, source_ref,
          proposed_content, proposed_content_hash, status, created_at
        ) VALUES (?, ?, ?, 'lint_contract', 'design_learning', ?, ?, ?, 'pending', ?)`,
      )
      .run(
        proposalId,
        params.spaceId,
        params.projectId,
        params.assetId,
        proposedContent,
        sha256Hex(proposedContent),
        now,
      );

    studioDb.db
      .prepare(
        `UPDATE design_assets
         SET adopted_project_id = ?, adopted_proposal_id = ?, status = 'adopted', updated_at = ?
         WHERE id = ? AND space_scope = ?`,
      )
      .run(params.projectId, proposalId, now, params.assetId, params.spaceId);

    return { proposalId };
  });
}

/**
 * Reverting adoption rejects the draft proposal while keeping the original raw design asset intact.
 */
export function revertDesignAdoption(
  studioDb: StudioDatabase,
  params: { spaceId: string; assetId: string; nowIso?: string },
): { reverted: boolean; rawAssetPreserved: boolean } {
  assertSpaceOperational(studioDb, params.spaceId);
  const now = params.nowIso ?? new Date().toISOString();

  return studioDb.transaction(() => {
    const asset = studioDb.db
      .prepare("SELECT adopted_proposal_id FROM design_assets WHERE id = ? AND space_scope = ?")
      .get(params.assetId, params.spaceId) as { adopted_proposal_id: string | null } | undefined;

    if (!asset?.adopted_proposal_id) {
      return { reverted: false, rawAssetPreserved: Boolean(asset) };
    }

    studioDb.db
      .prepare(
        `UPDATE project_doc_draft_proposals
         SET status = 'rejected'
         WHERE space_id = ? AND id = ?`,
      )
      .run(params.spaceId, asset.adopted_proposal_id);

    studioDb.db
      .prepare(
        `UPDATE design_assets
         SET adopted_project_id = NULL, adopted_proposal_id = NULL, status = 'reverted', updated_at = ?
         WHERE id = ? AND space_scope = ?`,
      )
      .run(now, params.assetId, params.spaceId);

    return { reverted: true, rawAssetPreserved: true };
  });
}

/**
 * Read-Only Observatory Analysis (#29):
 * validates target path within authorized root, never mutates project/factory state,
 * and isolates failures cleanly without polluting factory runs or Bot threads.
 */
export async function runReadOnlyInsightAnalysis(
  studioDb: StudioDatabase,
  params: {
    spaceScope: SpaceScope;
    authorizedRoot: string;
    targetRelativeDir: string;
    analyzeReadOnly: (resolvedDir: string) => Promise<string> | string;
    nowIso?: string;
  },
): Promise<{ id: string; status: "completed" | "failed"; summary: string }> {
  const id = `ins_${randomUUID()}`;
  const now = params.nowIso ?? new Date().toISOString();

  let resolvedDir: string;
  try {
    resolvedDir = resolvePathWithinRoot(params.authorizedRoot, params.targetRelativeDir);
  } catch (error) {
    const summary = error instanceof Error ? error.message : "PATH_ESCAPE_DENIED";
    studioDb.db
      .prepare(
        `INSERT INTO insight_analyses (id, space_scope, target_dir, summary, status, created_at)
         VALUES (?, ?, ?, ?, 'failed', ?)`,
      )
      .run(id, params.spaceScope, params.targetRelativeDir, summary, now);
    return { id, status: "failed", summary };
  }

  try {
    const summary = await params.analyzeReadOnly(resolvedDir);
    studioDb.db
      .prepare(
        `INSERT INTO insight_analyses (id, space_scope, target_dir, summary, status, created_at)
         VALUES (?, ?, ?, ?, 'completed', ?)`,
      )
      .run(id, params.spaceScope, params.targetRelativeDir, summary, now);
    return { id, status: "completed", summary };
  } catch (error) {
    const summary = error instanceof Error ? error.message : String(error);
    studioDb.db
      .prepare(
        `INSERT INTO insight_analyses (id, space_scope, target_dir, summary, status, created_at)
         VALUES (?, ?, ?, ?, 'failed', ?)`,
      )
      .run(id, params.spaceScope, params.targetRelativeDir, summary, now);
    return { id, status: "failed", summary };
  }
}
