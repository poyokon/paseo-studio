import { randomUUID } from "node:crypto";

interface VaultEntry {
  id: string;
  spaceId: string;
  name: string;
  kind: "api_key" | "password" | "ssh_key" | "totp";
  site?: string;
  username?: string;
  secretValue: string;
  revoked: boolean;
}

interface PendingUseRequest {
  requestId: string;
  spaceId: string;
  entryId: string;
  purpose: string;
  sessionGeneration: number;
  oneTimeReadEnabled: boolean;
  oneTimeReadConsumed: boolean;
  approved: boolean;
  revoked: boolean;
}

/**
 * Independent Vault & Temporary Credential Session Manager (#20 / #21):
 * - Plaintext stays strictly in memory (never written to DB, logs, briefs, or memories).
 * - Saving an entry NEVER authorizes using it; every use requires separate explicit approval.
 * - Locking the vault immediately increments `sessionGeneration` and invalidates all prior requests.
 * - One-time reads can be consumed at most once.
 */
export class StudioCredentialVault {
  private unlocked = false;
  private sessionGeneration = 0;
  private readonly entries = new Map<string, VaultEntry>();
  private readonly requests = new Map<string, PendingUseRequest>();

  private entryKey(spaceId: string, entryId: string): string {
    return `${spaceId}\u0000${entryId}`;
  }

  public isUnlocked(): boolean {
    return this.unlocked;
  }

  public unlock(): void {
    this.unlocked = true;
    this.sessionGeneration += 1;
  }

  public lock(): void {
    this.unlocked = false;
    this.sessionGeneration += 1;
    // Invalidate all outstanding approval requests immediately upon lock.
    for (const req of this.requests.values()) {
      req.revoked = true;
    }
  }

  /**
   * Saves a credential entry into a Space. Saving NEVER authorizes use.
   */
  public saveEntry(params: {
    id: string;
    spaceId: string;
    name: string;
    kind: VaultEntry["kind"];
    secretValue: string;
    site?: string;
    username?: string;
  }): { id: string; spaceId: string; name: string; authorizedForUse: false } {
    if (!this.unlocked) {
      throw new Error("VAULT_LOCKED");
    }
    this.entries.set(this.entryKey(params.spaceId, params.id), {
      id: params.id,
      spaceId: params.spaceId,
      name: params.name,
      kind: params.kind,
      site: params.site,
      username: params.username,
      secretValue: params.secretValue,
      revoked: false,
    });
    return { id: params.id, spaceId: params.spaceId, name: params.name, authorizedForUse: false };
  }

  public revokeEntry(params: { spaceId: string; entryId: string }): boolean {
    const entry = this.entries.get(this.entryKey(params.spaceId, params.entryId));
    if (!entry || entry.spaceId !== params.spaceId) return false;
    entry.revoked = true;
    entry.secretValue = "";
    for (const req of this.requests.values()) {
      if (req.spaceId === params.spaceId && req.entryId === params.entryId) {
        req.revoked = true;
      }
    }
    return true;
  }

  public requestUse(params: {
    spaceId: string;
    entryId: string;
    purpose: string;
    oneTimeReadEnabled?: boolean;
  }): { requestId: string; status: "pending_approval" } {
    if (!this.unlocked) throw new Error("VAULT_LOCKED");
    const entry = this.entries.get(this.entryKey(params.spaceId, params.entryId));
    if (!entry || entry.spaceId !== params.spaceId || entry.revoked) {
      throw new Error("CREDENTIAL_UNAVAILABLE");
    }
    const requestId = `credreq_${randomUUID()}`;
    this.requests.set(requestId, {
      requestId,
      spaceId: params.spaceId,
      entryId: params.entryId,
      purpose: params.purpose,
      sessionGeneration: this.sessionGeneration,
      oneTimeReadEnabled: params.oneTimeReadEnabled ?? false,
      oneTimeReadConsumed: false,
      approved: false,
      revoked: false,
    });
    return { requestId, status: "pending_approval" };
  }

  public approveUseRequest(params: { spaceId: string; requestId: string }): boolean {
    if (!this.unlocked) return false;
    const req = this.requests.get(params.requestId);
    if (
      !req ||
      req.spaceId !== params.spaceId ||
      req.revoked ||
      req.sessionGeneration !== this.sessionGeneration
    ) {
      return false;
    }
    req.approved = true;
    return true;
  }

  public executeWithCredential<T>(
    params: {
      spaceId: string;
      requestId: string;
      consumer: (secretValue: string) => T;
    },
  ): { ok: true; result: T } | { ok: false; reason: string } {
    if (!this.unlocked) return { ok: false, reason: "VAULT_LOCKED" };
    const req = this.requests.get(params.requestId);
    if (!req || req.spaceId !== params.spaceId) return { ok: false, reason: "REQUEST_NOT_FOUND" };
    if (req.revoked || req.sessionGeneration !== this.sessionGeneration) {
      return { ok: false, reason: "REQUEST_INVALIDATED" };
    }
    if (!req.approved) return { ok: false, reason: "APPROVAL_REQUIRED" };

    const entry = this.entries.get(this.entryKey(params.spaceId, req.entryId));
    if (!entry || entry.spaceId !== params.spaceId || entry.revoked) {
      return { ok: false, reason: "CREDENTIAL_REVOKED" };
    }

    if (req.oneTimeReadEnabled) {
      if (req.oneTimeReadConsumed) {
        return { ok: false, reason: "ONE_TIME_READ_EXHAUSTED" };
      }
      req.oneTimeReadConsumed = true;
    }

    return { ok: true, result: params.consumer(entry.secretValue) };
  }
}
