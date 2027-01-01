import { randomUUID } from "node:crypto";
import { getBotIdentity } from "../bots/identity";
import type { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";
import { evaluateAuthorization } from "./grants";

export type ToolGateDecisionKind = "allowed" | "denied" | "requires_human_approval";
export type HookDecision = "allow" | "deny" | "require_human";

export interface SodCheckInput {
  subjectKey: string;
  roleKind: "author" | "reviewer" | "releaser";
}

export interface EvaluateToolExecutionInput {
  spaceId: string;
  botId: string;
  humanPrincipalId: string;
  toolName: string;
  resourceRef: string;
  action: string;
  isWriteOperation: boolean;
  isRoutineContext?: boolean;
  lifecyclePhase?: "queued" | "running" | "late_callback" | "recovery";
  sodCheck?: SodCheckInput;
  nowIso?: string;
  decisionHook?: () => Promise<HookDecision> | HookDecision;
  hookTimeoutMs?: number;
}

export interface ToolGateResult {
  decision: ToolGateDecisionKind;
  reason: string;
  auditId: string;
}

function recordToolAudit(
  studioDb: StudioDatabase,
  params: {
    spaceId: string;
    botId: string;
    humanPrincipalId: string;
    toolName: string;
    resourceRef: string;
    action: string;
    decision: ToolGateDecisionKind;
    reason: string;
  },
): string {
  const auditId = `audit_${randomUUID()}`;
  const botExists = getBotIdentity(studioDb, params.spaceId, params.botId);
  if (!botExists) {
    return auditId;
  }
  studioDb.db
    .prepare(
      `INSERT INTO tool_approval_audit (
        id, space_id, bot_id, human_principal_id, tool_name, resource_ref, action, decision, reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      auditId,
      params.spaceId,
      params.botId,
      params.humanPrincipalId,
      params.toolName,
      params.resourceRef,
      params.action,
      params.decision,
      params.reason,
      new Date().toISOString(),
    );
  return auditId;
}

export function recordSodAction(
  studioDb: StudioDatabase,
  input: {
    id: string;
    spaceId: string;
    subjectKey: string;
    roleKind: "author" | "reviewer" | "releaser";
    botId: string;
    humanPrincipalId: string;
    nowIso?: string;
  },
): void {
  assertSpaceOperational(studioDb, input.spaceId);
  studioDb.db
    .prepare(
      `INSERT INTO sod_action_ledger (id, space_id, subject_key, role_kind, bot_id, human_principal_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.spaceId,
      input.subjectKey,
      input.roleKind,
      input.botId,
      input.humanPrincipalId,
      input.nowIso ?? new Date().toISOString(),
    );
}

async function runToolHookFailClosed(
  hook: () => Promise<HookDecision> | HookDecision,
  timeoutMs: number,
): Promise<{ decision: ToolGateDecisionKind; reason: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const out = await Promise.race<HookDecision>([
      Promise.resolve().then(() => hook()),
      new Promise<HookDecision>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("TOOL_HOOK_TIMEOUT")), timeoutMs);
      }),
    ]);
    if (out === "allow") return { decision: "allowed", reason: "HOOK_ALLOWED" };
    if (out === "require_human") {
      return { decision: "requires_human_approval", reason: "HOOK_REQUIRES_HUMAN" };
    }
    return { decision: "denied", reason: "HOOK_DENIED" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      decision: "denied",
      reason: message === "TOOL_HOOK_TIMEOUT" ? "TOOL_HOOK_TIMEOUT" : "TOOL_HOOK_ERROR",
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Fail-closed tool & approval gate (#19):
 * enforces Space authority/operational status, Bot toolPolicy & read-only routine bounds,
 * persistent AuthorizationGrant, Separation of Duties (checking BOTH botId AND humanPrincipalId),
 * and fail-closed decision hook evaluation with explicit human fallback.
 */
export async function evaluateToolExecution(
  studioDb: StudioDatabase,
  input: EvaluateToolExecutionInput,
): Promise<ToolGateResult> {
  const finish = (decision: ToolGateDecisionKind, reason: string): ToolGateResult => {
    const auditId = recordToolAudit(studioDb, {
      spaceId: input.spaceId,
      botId: input.botId,
      humanPrincipalId: input.humanPrincipalId,
      toolName: input.toolName,
      resourceRef: input.resourceRef,
      action: input.action,
      decision,
      reason,
    });
    return { decision, reason, auditId };
  };

  let space;
  try {
    space = assertSpaceOperational(studioDb, input.spaceId);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "SPACE_UNAVAILABLE";
    // Single-writer invariant: never write audit rows on a non-authority host or missing space.
    if (
      reason.startsWith("NON_AUTHORITY_HOST_WRITE_DENIED") ||
      reason.startsWith("SPACE_NOT_FOUND")
    ) {
      return { decision: "denied", reason, auditId: `audit_unpersisted_${randomUUID()}` };
    }
    return finish("denied", reason);
  }

  const bot = getBotIdentity(studioDb, input.spaceId, input.botId);
  if (!bot) {
    return finish("denied", "BOT_NOT_IN_SPACE");
  }

  if ((input.isRoutineContext || bot.toolPolicy.readOnly) && input.isWriteOperation) {
    return finish("denied", "READ_ONLY_WRITE_FORBIDDEN");
  }

  if (
    !bot.toolPolicy.allowedTools.includes(input.toolName) &&
    !bot.toolPolicy.allowedTools.includes("*")
  ) {
    return finish("denied", "TOOL_NOT_ALLOWED_BY_BOT_POLICY");
  }

  const grantDecision = await evaluateAuthorization(studioDb, {
    spaceId: input.spaceId,
    principalId: input.humanPrincipalId,
    resourceRef: input.resourceRef,
    action: input.action,
    nowIso: input.nowIso,
  });
  if (!grantDecision.allowed) {
    const phaseTag = input.lifecyclePhase ? `:${input.lifecyclePhase}` : "";
    return finish("denied", `GRANT_DENIED${phaseTag}:${grantDecision.reason}`);
  }

  // Separation of Duties: block same humanPrincipalId (even via a second Bot shell) or same botId.
  if (input.sodCheck && input.sodCheck.roleKind !== "author") {
    const authors = studioDb.db
      .prepare(
        `SELECT bot_id, human_principal_id
         FROM sod_action_ledger
         WHERE space_id = ? AND subject_key = ? AND role_kind = 'author'`,
      )
      .all(input.spaceId, input.sodCheck.subjectKey) as Array<{
      bot_id: string;
      human_principal_id: string;
    }>;

    for (const author of authors) {
      if (
        space.sodPolicy.enforceDistinctHumanPrincipal &&
        author.human_principal_id === input.humanPrincipalId
      ) {
        return finish("denied", "SOD_SAME_HUMAN_PRINCIPAL");
      }
      if (space.sodPolicy.enforceDistinctBotIdentity && author.bot_id === input.botId) {
        return finish("denied", "SOD_SAME_BOT_IDENTITY");
      }
    }
  }

  if (input.decisionHook) {
    const hookResult = await runToolHookFailClosed(
      input.decisionHook,
      input.hookTimeoutMs ?? 500,
    );
    return finish(hookResult.decision, hookResult.reason);
  }

  if (input.isWriteOperation && !bot.toolPolicy.autoApproveTools.includes(input.toolName)) {
    return finish("requires_human_approval", "HUMAN_APPROVAL_REQUIRED");
  }

  return finish("allowed", "ALLOWED");
}

interface StoredSecretEntry {
  spaceId: string;
  label: string;
  value: string;
  revoked: boolean;
}

/**
 * Minimal fail-closed Secret Proxy (M1-4):
 * holds opaque Space-scoped secret handles strictly in memory (never written to SQLite,
 * logs, memories, or briefs) and gates every use through `evaluateToolExecution`.
 */
export class StudioSecretProxy {
  private readonly entries = new Map<string, StoredSecretEntry>();

  private keyFor(spaceId: string, handleId: string): string {
    return `${spaceId}\u0000${handleId}`;
  }

  public registerHandle(params: {
    handleId: string;
    spaceId: string;
    label: string;
    secretValue: string;
  }): void {
    this.entries.set(this.keyFor(params.spaceId, params.handleId), {
      spaceId: params.spaceId,
      label: params.label,
      value: params.secretValue,
      revoked: false,
    });
  }

  public revokeHandle(params: { spaceId: string; handleId: string }): boolean {
    const entry = this.entries.get(this.keyFor(params.spaceId, params.handleId));
    if (!entry || entry.spaceId !== params.spaceId) return false;
    entry.revoked = true;
    entry.value = "";
    return true;
  }

  public async useSecret<T>(
    studioDb: StudioDatabase,
    params: {
      spaceId: string;
      handleId: string;
      botId: string;
      humanPrincipalId: string;
      resourceRef: string;
      nowIso?: string;
      decisionHook?: () => Promise<HookDecision> | HookDecision;
      hookTimeoutMs?: number;
      consumer: (secretValue: string) => Promise<T> | T;
    },
  ): Promise<{ ok: true; result: T } | { ok: false; decision: ToolGateDecisionKind; reason: string }> {
    const key = this.keyFor(params.spaceId, params.handleId);
    const entry = this.entries.get(key);
    if (!entry) {
      return { ok: false, decision: "denied", reason: "SECRET_HANDLE_NOT_FOUND" };
    }
    if (entry.spaceId !== params.spaceId) {
      return { ok: false, decision: "denied", reason: "SECRET_SPACE_MISMATCH" };
    }
    if (entry.revoked) {
      return { ok: false, decision: "denied", reason: "SECRET_REVOKED" };
    }

    const gate = await evaluateToolExecution(studioDb, {
      spaceId: params.spaceId,
      botId: params.botId,
      humanPrincipalId: params.humanPrincipalId,
      toolName: "secret.use",
      resourceRef: params.resourceRef,
      action: "secret.use",
      isWriteOperation: true,
      nowIso: params.nowIso,
      decisionHook: params.decisionHook,
      hookTimeoutMs: params.hookTimeoutMs,
    });

    if (gate.decision !== "allowed") {
      return { ok: false, decision: gate.decision, reason: gate.reason };
    }

    // Re-verify live handle state after async gate evaluation to close revocation TOCTOU windows.
    const current = this.entries.get(key);
    if (!current || current.spaceId !== params.spaceId || current.revoked) {
      return { ok: false, decision: "denied", reason: "SECRET_REVOKED" };
    }

    const result = await params.consumer(current.value);
    return { ok: true, result };
  }
}
