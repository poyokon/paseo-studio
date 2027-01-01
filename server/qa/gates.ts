import { randomUUID } from "node:crypto";
import { sha256Hex } from "../../shared/hash";
import type { StudioDatabase } from "../db/client";
import { recordTrustedVerificationArtifact } from "./runner";

export interface CheckExecutionOutput {
  passed: boolean;
  exitCode: number;
  executedTestCount: number;
  assertionDelta: number;
  durationMs: number;
  rawLog: string;
  summary: string;
}

/**
 * Blocks silent test/assertion deletion ("迎合测试式错改") unless explicit
 * Test Gardening authorization (ADR-014) has been granted.
 */
export function evaluateAssertionDeltaGate(params: {
  assertionDelta: number;
  explicitTestGardeningAuthorized?: boolean;
}): { allowed: boolean; reason: string } {
  if (params.assertionDelta < 0 && !params.explicitTestGardeningAuthorized) {
    return { allowed: false, reason: "TEST_ASSERTION_REDUCTION_BLOCKED" };
  }
  return {
    allowed: true,
    reason:
      params.assertionDelta < 0 ? "TEST_GARDENING_AUTHORIZED" : "ASSERTION_DELTA_OK",
  };
}

export interface DeterministicGateResult {
  passed: boolean;
  reason: string;
  artifactIds: string[];
  totalDurationMs: number;
}

/**
 * Executes candidate-commit Architecture Lint + Headless Deterministic Integration Tests
 * exclusively through Studio's isolated Runner and persists read-only VerificationArtifacts.
 */
export async function runCandidateDeterministicGate(
  studioDb: StudioDatabase,
  params: {
    spaceId: string;
    runId: string;
    executionBaselineRevisionId: string;
    commitShaByRepo: Record<string, string>;
    explicitTestGardeningAuthorized?: boolean;
    executeArchLint: () => Promise<CheckExecutionOutput> | CheckExecutionOutput;
    executeIntegrationTests: () => Promise<CheckExecutionOutput> | CheckExecutionOutput;
  },
): Promise<DeterministicGateResult> {
  const artifactIds: string[] = [];

  const lintOut = await params.executeArchLint();
  const lintArt = recordTrustedVerificationArtifact(studioDb, {
    id: `art_lint_${randomUUID()}`,
    spaceId: params.spaceId,
    runId: params.runId,
    executionBaselineRevisionId: params.executionBaselineRevisionId,
    commitShaByRepo: params.commitShaByRepo,
    kind: "arch_lint",
    outcome: lintOut.passed ? "passed" : "failed",
    exitCode: lintOut.exitCode,
    executedTestCount: lintOut.executedTestCount,
    assertionDelta: 0,
    durationMs: lintOut.durationMs,
    rawLogHash: sha256Hex(lintOut.rawLog),
    evidenceSummary: lintOut.summary,
  });
  artifactIds.push(lintArt.id);

  if (!lintOut.passed) {
    return {
      passed: false,
      reason: "ARCH_LINT_FAILED",
      artifactIds,
      totalDurationMs: lintOut.durationMs,
    };
  }

  const testOut = await params.executeIntegrationTests();
  const deltaGate = evaluateAssertionDeltaGate({
    assertionDelta: testOut.assertionDelta,
    explicitTestGardeningAuthorized: params.explicitTestGardeningAuthorized,
  });

  const effectivePassed = testOut.passed && testOut.exitCode === 0 && testOut.executedTestCount > 0 && deltaGate.allowed;
  const testArt = recordTrustedVerificationArtifact(studioDb, {
    id: `art_int_${randomUUID()}`,
    spaceId: params.spaceId,
    runId: params.runId,
    executionBaselineRevisionId: params.executionBaselineRevisionId,
    commitShaByRepo: params.commitShaByRepo,
    kind: "integration_test",
    outcome: effectivePassed ? "passed" : "failed",
    exitCode: testOut.exitCode,
    executedTestCount: testOut.executedTestCount,
    assertionDelta: testOut.assertionDelta,
    durationMs: testOut.durationMs,
    rawLogHash: sha256Hex(testOut.rawLog),
    evidenceSummary: deltaGate.allowed
      ? testOut.summary
      : `${testOut.summary} [BLOCKED: ${deltaGate.reason}]`,
  });
  artifactIds.push(testArt.id);

  return {
    passed: effectivePassed,
    reason: !deltaGate.allowed
      ? deltaGate.reason
      : effectivePassed
        ? "DETERMINISTIC_GATES_PASSED"
        : "INTEGRATION_TESTS_FAILED",
    artifactIds,
    totalDurationMs: lintOut.durationMs + testOut.durationMs,
  };
}
