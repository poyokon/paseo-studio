import type { PipelineProfile } from "./studio";

export interface EffectivePipelinePolicy {
  profile: PipelineProfile;
  requireFullPlanDesign: boolean;
  requireDualAgentCrossCheck: boolean;
  /** Hard invariants: always true regardless of profile or overrides. */
  archLintRequired: true;
  assertionDeltaGateRequired: true;
  ciMode: "local_main_ci" | "remote_ci_required" | "local_fast_check";
  backwardCompatGateEnabled: boolean;
  exploratoryQaEnabled: boolean;
  requireIndependentPrReview: boolean;
  separatePreviewAndReleaseApproval: boolean;
  postMergeStagingQaEnabled: boolean;
}

export interface PipelinePolicyOverrides {
  backwardCompatGateEnabled?: boolean;
  exploratoryQaEnabled?: boolean;
  postMergeStagingQaEnabled?: boolean;
  ciMode?: "local_main_ci" | "remote_ci_required" | "local_fast_check";
}

const BASE_PROFILES: Record<PipelineProfile, EffectivePipelinePolicy> = {
  solo_autonomous: {
    profile: "solo_autonomous",
    requireFullPlanDesign: true,
    requireDualAgentCrossCheck: true,
    archLintRequired: true,
    assertionDeltaGateRequired: true,
    ciMode: "local_main_ci",
    backwardCompatGateEnabled: false,
    exploratoryQaEnabled: true,
    requireIndependentPrReview: false,
    separatePreviewAndReleaseApproval: false,
    postMergeStagingQaEnabled: true,
  },
  team_governed: {
    profile: "team_governed",
    requireFullPlanDesign: true,
    requireDualAgentCrossCheck: true,
    archLintRequired: true,
    assertionDeltaGateRequired: true,
    ciMode: "remote_ci_required",
    backwardCompatGateEnabled: true,
    exploratoryQaEnabled: true,
    requireIndependentPrReview: true,
    separatePreviewAndReleaseApproval: true,
    postMergeStagingQaEnabled: true,
  },
  fast_hotfix: {
    profile: "fast_hotfix",
    requireFullPlanDesign: false,
    requireDualAgentCrossCheck: false,
    archLintRequired: true,
    assertionDeltaGateRequired: true,
    ciMode: "local_fast_check",
    backwardCompatGateEnabled: false,
    exploratoryQaEnabled: true,
    requireIndependentPrReview: false,
    separatePreviewAndReleaseApproval: false,
    postMergeStagingQaEnabled: false,
  },
};

/**
 * Resolves the effective pipeline policy for a Space or Project.
 * Architecture Lint and Assertion Delta gates are hard invariants that can never be disabled.
 */
export function resolveEffectivePipelinePolicy(
  profile: PipelineProfile,
  overrides?: PipelinePolicyOverrides,
): EffectivePipelinePolicy {
  const base = BASE_PROFILES[profile];
  return {
    ...base,
    ...overrides,
    archLintRequired: true,
    assertionDeltaGateRequired: true,
  };
}
