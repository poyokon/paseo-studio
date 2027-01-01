import { randomUUID } from "node:crypto";
import type { StudioDatabase } from "../db/client";
import { assertSpaceOperational } from "../spaces/service";
import type { SpaceScope } from "./personal-tools";

export interface AcpProviderConfig {
  id: string;
  name: string;
  command: string;
  enabled: boolean;
  apiKeySecret?: string;
}

/**
 * ACP Provider Registry (#26):
 * disabled providers never start, and admin read views always mask secrets.
 */
export class AcpProviderRegistry {
  private readonly configs = new Map<string, AcpProviderConfig>();
  private readonly startedIds = new Set<string>();

  public register(config: AcpProviderConfig): void {
    this.configs.set(config.id, config);
  }

  public startEnabledProviders(): string[] {
    const launched: string[] = [];
    for (const cfg of this.configs.values()) {
      if (cfg.enabled) {
        this.startedIds.add(cfg.id);
        launched.push(cfg.id);
      }
    }
    return launched;
  }

  public isRunning(providerId: string): boolean {
    return this.startedIds.has(providerId);
  }

  public listSanitizedConfigs(): Array<{
    id: string;
    name: string;
    command: string;
    enabled: boolean;
    hasSecretConfigured: boolean;
  }> {
    return [...this.configs.values()].map((cfg) => ({
      id: cfg.id,
      name: cfg.name,
      command: cfg.command,
      enabled: cfg.enabled,
      hasSecretConfigured: Boolean(cfg.apiKeySecret && cfg.apiKeySecret.length > 0),
    }));
  }
}

/**
 * Token & Quota Ledger (#27):
 * isolated from business write transactions and deduplicates by `turnKey` so reconnects never double-count.
 */
export function recordTokenUsage(
  studioDb: StudioDatabase,
  input: {
    spaceScope: SpaceScope;
    provider: string;
    model: string;
    turnKey: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    recordedAt?: string;
  },
): { recorded: boolean; deduplicated: boolean } {
  if (input.spaceScope !== "global_personal") {
    assertSpaceOperational(studioDb, input.spaceScope);
  }
  const res = studioDb.db
    .prepare(
      `INSERT OR IGNORE INTO token_ledger (
        id, space_scope, provider, model, turn_key, input_tokens, output_tokens, duration_ms, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `tok_${randomUUID()}`,
      input.spaceScope,
      input.provider,
      input.model,
      input.turnKey,
      input.inputTokens,
      input.outputTokens,
      input.durationMs,
      input.recordedAt ?? new Date().toISOString(),
    );
  const inserted = Number(res.changes) === 1;
  return { recorded: inserted, deduplicated: !inserted };
}

export function summarizeTokenLedger(
  studioDb: StudioDatabase,
  spaceScope: SpaceScope,
): { totalInputTokens: number; totalOutputTokens: number; turnCount: number } {
  const row = studioDb.db
    .prepare(
      `SELECT COALESCE(SUM(input_tokens), 0) AS inp,
              COALESCE(SUM(output_tokens), 0) AS outp,
              COUNT(*) AS turns
       FROM token_ledger
       WHERE space_scope = ?`,
    )
    .get(spaceScope) as { inp: number; outp: number; turns: number };
  return {
    totalInputTokens: Number(row.inp ?? 0),
    totalOutputTokens: Number(row.outp ?? 0),
    turnCount: Number(row.turns ?? 0),
  };
}

/**
 * Optional Model Fingerprint Probe (#28):
 * never actively probes when disabled, and never reports `unknown` as `drifted`.
 */
export async function evaluateModelFingerprint(
  studioDb: StudioDatabase,
  params: {
    provider: string;
    model: string;
    probeEnabled: boolean;
    baselineSignature: string | null;
    runProbe: () => Promise<string | null>;
    nowIso?: string;
  },
): Promise<{ probed: boolean; status: "unknown" | "matched" | "drifted" }> {
  if (!params.probeEnabled) {
    return { probed: false, status: "unknown" };
  }

  const observed = await params.runProbe();
  let status: "unknown" | "matched" | "drifted" = "unknown";
  if (observed && params.baselineSignature) {
    status = observed === params.baselineSignature ? "matched" : "drifted";
  }

  studioDb.db
    .prepare(
      `INSERT INTO model_fingerprints (id, provider, model, baseline_signature, observed_signature, status, probed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `fp_${randomUUID()}`,
      params.provider,
      params.model,
      params.baselineSignature,
      observed,
      status,
      params.nowIso ?? new Date().toISOString(),
    );

  return { probed: true, status };
}
