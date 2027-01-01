import { randomUUID } from "node:crypto";
import { sha256Hex } from "../../shared/hash";
import type { StudioDatabase } from "../db/client";
import { recordTrustedVerificationArtifact } from "./runner";

export interface CompatCheckOutput {
  passed: boolean;
  exitCode: number;
  executedContractCount: number;
  durationMs: number;
  rawLog: string;
  summary: string;
}

/**
 * Optional Backward-Compatibility Gate (M3b-2):
 * runs old-client / legacy contract suites against candidate backend changes.
 */
export async function runBackwardCompatibilityGate(
  studioDb: StudioDatabase,
  params: {
    spaceId: string;
    runId: string;
    executionBaselineRevisionId: string;
    commitShaByRepo: Record<string, string>;
    legacyClientVersion: string;
    executeCompatSuite: () => Promise<CompatCheckOutput> | CompatCheckOutput;
  },
): Promise<{ passed: boolean; artifactId: string; summary: string }> {
  const out = await params.executeCompatSuite();
  const art = recordTrustedVerificationArtifact(studioDb, {
    id: `art_compat_${randomUUID()}`,
    spaceId: params.spaceId,
    runId: params.runId,
    executionBaselineRevisionId: params.executionBaselineRevisionId,
    commitShaByRepo: params.commitShaByRepo,
    kind: "compat",
    outcome: out.passed ? "passed" : "failed",
    exitCode: out.exitCode,
    executedTestCount: out.executedContractCount,
    assertionDelta: 0,
    durationMs: out.durationMs,
    rawLogHash: sha256Hex(out.rawLog),
    evidenceSummary: `[compat vs ${params.legacyClientVersion}] ${out.summary}`,
  });

  return { passed: out.passed, artifactId: art.id, summary: out.summary };
}

export interface SampleFile {
  relPath: string;
  content: string;
}

export interface CandidateLintRule {
  id: string;
  description: string;
  detect(file: SampleFile): string | null;
}

export interface LintGraduationResult {
  graduated: boolean;
  ruleId: string;
  missedBadPaths: string[];
  falsePositivePaths: string[];
}

/**
 * Architecture Lint "Mistake Graduation" (M3b-3):
 * A candidate rule proposed from an Exploratory QA or incident root cause only graduates
 * if it catches 100% of badSamples AND triggers zero false positives on existing goodFiles.
 */
export function evaluateLintRuleGraduation(
  rule: CandidateLintRule,
  params: { badSamples: readonly SampleFile[]; goodFiles: readonly SampleFile[] },
): LintGraduationResult {
  const missedBadPaths: string[] = [];
  for (const bad of params.badSamples) {
    if (rule.detect(bad) === null) {
      missedBadPaths.push(bad.relPath);
    }
  }

  const falsePositivePaths: string[] = [];
  for (const good of params.goodFiles) {
    if (rule.detect(good) !== null) {
      falsePositivePaths.push(good.relPath);
    }
  }

  return {
    graduated: missedBadPaths.length === 0 && falsePositivePaths.length === 0,
    ruleId: rule.id,
    missedBadPaths,
    falsePositivePaths,
  };
}
