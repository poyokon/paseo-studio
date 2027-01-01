import { useStudioCopy } from "./language";
import { useMemo } from "react";
import { Text, View } from "react-native";
import type { PipelineProfile, SpaceIsolationMode } from "../shared/studio";

export interface GovernancePanelProps {
  spaceName: string;
  authorityHostId: string;
  isolationMode: SpaceIsolationMode;
  profile: PipelineProfile;
  paused: boolean;
  faultCount: number;
  guardrailRuleCount: number;
  openAlertCount: number;
  activeWorktreeCount: number;
  compact: boolean;
  colors: {
    surface1: string;
    border: string;
    foreground: string;
    foregroundMuted: string;
  };
  fontSize?: { sm?: number; base?: number };
}

export function GovernancePanel({
  spaceName,
  authorityHostId,
  isolationMode,
  profile,
  paused,
  faultCount,
  guardrailRuleCount,
  openAlertCount,
  activeWorktreeCount,
  compact,
  colors,
  fontSize,
}: GovernancePanelProps) {
  const copy = useStudioCopy();
  const styles = useMemo(
    () => ({
      card: {
        padding: compact ? 12 : 16,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        marginBottom: 12,
      },
      title: {
        color: colors.foreground,
        fontSize: fontSize?.base ?? 15,
        fontWeight: "600" as const,
        marginBottom: 6,
      },
      row: {
        color: colors.foregroundMuted,
        fontSize: fontSize?.sm ?? 13,
        marginBottom: 4,
      },
    }),
    [colors, compact, fontSize],
  );

  return (
    <View style={styles.card}>
      <Text style={styles.title}>{copy.spaceManagement} · {spaceName}</Text>
      <Text style={styles.row}>
        {copy.authority}: {authorityHostId} · {copy.isolation}: {copy.label(isolationMode)} · {copy.status}:{" "}
        {paused ? `${copy.paused} (${faultCount} ${copy.faults})` : copy.operational}
      </Text>
      <Text style={styles.row}>
        {copy.profile}: {copy.label(profile)} · {copy.guardrails}: {guardrailRuleCount}
      </Text>
      <Text style={styles.row}>
        {copy.alerts}: {openAlertCount} · {copy.worktrees}: {activeWorktreeCount}
      </Text>
    </View>
  );
}
