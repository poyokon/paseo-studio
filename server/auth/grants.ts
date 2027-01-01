import type { StudioDatabase } from "../db/client";

export interface CreateGrantInput {
  id: string;
  spaceId: string;
  principalId: string;
  resourceRef: string;
  actions: readonly string[];
  authVersion: number;
  expiresAt: string;
  createdAt?: string;
}

export interface AuthorizationCheckInput {
  spaceId: string;
  principalId: string;
  resourceRef: string;
  action: string;
  minAuthVersion?: number;
  nowIso?: string;
  /**
   * Optional external/host policy hook.
   * Evaluated fail-closed: any throw, timeout, or non-true return denies the action.
   */
  decisionHook?: () => Promise<boolean> | boolean;
  hookTimeoutMs?: number;
}

export interface AuthorizationDecision {
  allowed: boolean;
  reason: string;
  grantId?: string;
  authVersion?: number;
}

export function createAuthorizationGrant(studioDb: StudioDatabase, input: CreateGrantInput): void {
  studioDb.assertSpaceWriteAuthority(input.spaceId);
  studioDb.db
    .prepare(
      `INSERT INTO authorization_grants
        (id, space_id, principal_id, resource_ref, actions_json, auth_version, expires_at, revoked_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .run(
      input.id,
      input.spaceId,
      input.principalId,
      input.resourceRef,
      JSON.stringify([...input.actions]),
      input.authVersion,
      input.expiresAt,
      input.createdAt ?? new Date().toISOString(),
    );
}

export function revokeAuthorizationGrant(
  studioDb: StudioDatabase,
  params: { spaceId: string; grantId: string; revokedAt?: string },
): boolean {
  studioDb.assertSpaceWriteAuthority(params.spaceId);
  const result = studioDb.db
    .prepare(
      `UPDATE authorization_grants
       SET revoked_at = ?
       WHERE space_id = ? AND id = ? AND revoked_at IS NULL`,
    )
    .run(params.revokedAt ?? new Date().toISOString(), params.spaceId, params.grantId);
  return Number(result.changes) > 0;
}

async function runDecisionHookFailClosed(
  hook: () => Promise<boolean> | boolean,
  timeoutMs: number,
): Promise<{ ok: boolean; reason: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const decision = await Promise.race<boolean>([
      Promise.resolve().then(() => hook()),
      new Promise<boolean>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("DECISION_HOOK_TIMEOUT")), timeoutMs);
      }),
    ]);
    if (decision !== true) {
      return { ok: false, reason: "DECISION_HOOK_DENIED" };
    }
    return { ok: true, reason: "OK" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: message === "DECISION_HOOK_TIMEOUT" ? "DECISION_HOOK_TIMEOUT" : "DECISION_HOOK_ERROR",
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Evaluates persistent background authorization strictly fail-closed:
 * checks space write authority, unrevoked non-expired grant matching principal/resource/action/authVersion,
 * and optional decision hook (throwing or timing out denies).
 */
export async function evaluateAuthorization(
  studioDb: StudioDatabase,
  input: AuthorizationCheckInput,
): Promise<AuthorizationDecision> {
  try {
    studioDb.assertSpaceWriteAuthority(input.spaceId);
  } catch (error) {
    return {
      allowed: false,
      reason: error instanceof Error ? error.message : "SPACE_AUTHORITY_DENIED",
    };
  }

  const nowIso = input.nowIso ?? new Date().toISOString();
  const minVersion = input.minAuthVersion ?? 1;

  const rows = studioDb.db
    .prepare(
      `SELECT id, actions_json, auth_version, expires_at
       FROM authorization_grants
       WHERE space_id = ?
         AND principal_id = ?
         AND (resource_ref = ? OR resource_ref = '*')
         AND revoked_at IS NULL
         AND auth_version >= ?
       ORDER BY auth_version DESC`,
    )
    .all(input.spaceId, input.principalId, input.resourceRef, minVersion) as Array<{
    id: string;
    actions_json: string;
    auth_version: number;
    expires_at: string;
  }>;

  const nowMs = Date.parse(nowIso);
  if (Number.isNaN(nowMs)) {
    return { allowed: false, reason: "INVALID_TIMESTAMP" };
  }

  const matched = rows.find((row) => {
    const expiresMs = Date.parse(row.expires_at);
    if (Number.isNaN(expiresMs) || expiresMs <= nowMs) return false;
    const actions = JSON.parse(row.actions_json) as string[];
    return actions.includes(input.action) || actions.includes("*");
  });

  if (!matched) {
    return { allowed: false, reason: "NO_ACTIVE_GRANT" };
  }

  if (input.decisionHook) {
    const hookResult = await runDecisionHookFailClosed(
      input.decisionHook,
      input.hookTimeoutMs ?? 500,
    );
    if (!hookResult.ok) {
      return { allowed: false, reason: hookResult.reason };
    }
  }

  return {
    allowed: true,
    reason: "GRANTED",
    grantId: matched.id,
    authVersion: matched.auth_version,
  };
}
