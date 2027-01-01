import type { PipelineProfile, SpaceIsolationMode } from "../../shared/studio";
import type { StudioDatabase } from "../db/client";

export interface AuthorityPolicy {
  freezePrincipals: string[];
  approveMilestonePrincipals: string[];
  releasePrincipals: string[];
  governancePrincipals: string[];
}

export interface SeparationOfDutiesPolicy {
  enforceDistinctHumanPrincipal: boolean;
  enforceDistinctBotIdentity: boolean;
}

export interface SpaceQuotaPolicy {
  maxConcurrentRuns: number;
  maxIssueAttempts: number;
  maxMilestoneRework: number;
  monthlyTokenBudget: number;
}

export interface SpaceRecord {
  id: string;
  slug: string;
  name: string;
  authorityHostId: string;
  isolationMode: SpaceIsolationMode;
  defaultProfile: PipelineProfile;
  authorityPolicy: AuthorityPolicy;
  sodPolicy: SeparationOfDutiesPolicy;
  quota: SpaceQuotaPolicy;
  paused: boolean;
  faultCount: number;
  createdAt: string;
}

export interface CreateSpaceInput {
  id: string;
  slug: string;
  name: string;
  isolationMode: SpaceIsolationMode;
  defaultProfile: PipelineProfile;
  authorityPolicy?: Partial<AuthorityPolicy>;
  sodPolicy?: Partial<SeparationOfDutiesPolicy>;
  quota?: Partial<SpaceQuotaPolicy>;
  createdAt?: string;
}

const DEFAULT_AUTHORITY_POLICY: AuthorityPolicy = {
  freezePrincipals: [],
  approveMilestonePrincipals: [],
  releasePrincipals: [],
  governancePrincipals: [],
};

const DEFAULT_SOD_POLICY: SeparationOfDutiesPolicy = {
  enforceDistinctHumanPrincipal: true,
  enforceDistinctBotIdentity: true,
};

const DEFAULT_QUOTA: SpaceQuotaPolicy = {
  maxConcurrentRuns: 4,
  maxIssueAttempts: 3,
  maxMilestoneRework: 6,
  monthlyTokenBudget: 10_000_000,
};

interface RawSpaceJoinedRow {
  id: string;
  slug: string;
  name: string;
  authority_host_id: string;
  isolation_mode: SpaceIsolationMode;
  default_profile: PipelineProfile;
  created_at: string;
  authority_policy_json: string | null;
  sod_policy_json: string | null;
  quota_json: string | null;
  paused: number | null;
  fault_count: number | null;
}

function mapSpaceRow(row: RawSpaceJoinedRow): SpaceRecord {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    authorityHostId: row.authority_host_id,
    isolationMode: row.isolation_mode,
    defaultProfile: row.default_profile,
    authorityPolicy: row.authority_policy_json
      ? (JSON.parse(row.authority_policy_json) as AuthorityPolicy)
      : { ...DEFAULT_AUTHORITY_POLICY },
    sodPolicy: row.sod_policy_json
      ? (JSON.parse(row.sod_policy_json) as SeparationOfDutiesPolicy)
      : { ...DEFAULT_SOD_POLICY },
    quota: row.quota_json
      ? (JSON.parse(row.quota_json) as SpaceQuotaPolicy)
      : { ...DEFAULT_QUOTA },
    paused: row.paused === 1,
    faultCount: Number(row.fault_count ?? 0),
    createdAt: row.created_at,
  };
}

/**
 * Creates an isolated Space anchored to this host as its single writer (`authorityHostId`).
 * Starts with zero inherited grants or tools from any other Space.
 */
export function createSpace(studioDb: StudioDatabase, input: CreateSpaceInput): SpaceRecord {
  const now = input.createdAt ?? new Date().toISOString();
  const authorityPolicy: AuthorityPolicy = {
    ...DEFAULT_AUTHORITY_POLICY,
    ...input.authorityPolicy,
  };
  const sodPolicy: SeparationOfDutiesPolicy = {
    ...DEFAULT_SOD_POLICY,
    ...input.sodPolicy,
  };
  const quota: SpaceQuotaPolicy = {
    ...DEFAULT_QUOTA,
    ...input.quota,
  };

  return studioDb.transaction(() => {
    studioDb.db
      .prepare(
        `INSERT INTO spaces (id, slug, name, authority_host_id, isolation_mode, default_profile, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.slug,
        input.name,
        studioDb.hostId,
        input.isolationMode,
        input.defaultProfile,
        now,
      );

    studioDb.db
      .prepare(
        `INSERT INTO space_policies (space_id, authority_policy_json, sod_policy_json, quota_json, paused, fault_count, updated_at)
         VALUES (?, ?, ?, ?, 0, 0, ?)`,
      )
      .run(
        input.id,
        JSON.stringify(authorityPolicy),
        JSON.stringify(sodPolicy),
        JSON.stringify(quota),
        now,
      );

    return getSpace(studioDb, input.id)!;
  });
}

export function getSpace(studioDb: StudioDatabase, spaceId: string): SpaceRecord | null {
  const row = studioDb.db
    .prepare(
      `SELECT s.id, s.slug, s.name, s.authority_host_id, s.isolation_mode, s.default_profile, s.created_at,
              p.authority_policy_json, p.sod_policy_json, p.quota_json, p.paused, p.fault_count
       FROM spaces s
       LEFT JOIN space_policies p ON p.space_id = s.id
       WHERE s.id = ?`,
    )
    .get(spaceId) as unknown as RawSpaceJoinedRow | undefined;

  return row ? mapSpaceRow(row) : null;
}

/**
 * Authorized Control Tower listing: returns ONLY spaces explicitly allowed by `allowedSpaceIds`
 * (or all spaces owned by this host when `allowedSpaceIds` is omitted for host-owner overview).
 * Never leaks unauthorized space names or counts.
 */
export function listAuthorizedSpaces(
  studioDb: StudioDatabase,
  options?: { allowedSpaceIds?: readonly string[] },
): SpaceRecord[] {
  if (options?.allowedSpaceIds) {
    if (options.allowedSpaceIds.length === 0) return [];
    const results: SpaceRecord[] = [];
    for (const spaceId of options.allowedSpaceIds) {
      const space = getSpace(studioDb, spaceId);
      if (space) results.push(space);
    }
    return results;
  }

  const rows = studioDb.db
    .prepare(
      `SELECT s.id, s.slug, s.name, s.authority_host_id, s.isolation_mode, s.default_profile, s.created_at,
              p.authority_policy_json, p.sod_policy_json, p.quota_json, p.paused, p.fault_count
       FROM spaces s
       LEFT JOIN space_policies p ON p.space_id = s.id
       WHERE s.authority_host_id = ?
       ORDER BY s.created_at ASC`,
    )
    .all(studioDb.hostId) as unknown as RawSpaceJoinedRow[];

  return rows.map(mapSpaceRow);
}

/**
 * Isolates failures or pauses to a single Space without impacting any other Space.
 */
export function setSpacePaused(
  studioDb: StudioDatabase,
  params: { spaceId: string; paused: boolean; incrementFault?: boolean },
): SpaceRecord {
  studioDb.assertSpaceWriteAuthority(params.spaceId);
  const now = new Date().toISOString();
  studioDb.db
    .prepare(
      `UPDATE space_policies
       SET paused = ?,
           fault_count = fault_count + ?,
           updated_at = ?
       WHERE space_id = ?`,
    )
    .run(params.paused ? 1 : 0, params.incrementFault ? 1 : 0, now, params.spaceId);

  return getSpace(studioDb, params.spaceId)!;
}

export function assertSpaceOperational(studioDb: StudioDatabase, spaceId: string): SpaceRecord {
  studioDb.assertSpaceWriteAuthority(spaceId);
  const space = getSpace(studioDb, spaceId);
  if (!space) {
    throw new Error(`SPACE_NOT_FOUND:${spaceId}`);
  }
  if (space.paused) {
    throw new Error(`SPACE_PAUSED:${spaceId}`);
  }
  return space;
}
