import { useStudioCopy } from "./language";
import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import type { DecisionVerdict } from "../shared/studio";

export interface DecisionInboxItem {
  briefId: string;
  spaceId: string;
  projectTitle: string;
  milestoneTitle: string;
  executionBaselineRevisionId: string;
  candidateManifestHash: string;
  recommendedVerdict: DecisionVerdict;
  passedArtifacts: number;
  failedArtifacts: number;
  unverifiedArtifacts: number;
  totalDurationMs: number;
  previewFresh: boolean;
}

export interface DecisionInboxPanelProps {
  items: readonly DecisionInboxItem[];
  onDecide?: (briefId: string, verdict: DecisionVerdict) => void;
  compact: boolean;
  colors: {
    surface1: string;
    surface2: string;
    border: string;
    foreground: string;
    foregroundMuted: string;
    accent: string;
  };
  fontSize?: { sm?: number; base?: number };
}

const VERDICTS: readonly DecisionVerdict[] = ["ship", "fix_now", "ask", "defer"];

export function DecisionInboxPanel({
  items,
  onDecide,
  compact,
  colors,
  fontSize,
}: DecisionInboxPanelProps) {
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
        marginBottom: 4,
      },
      meta: {
        color: colors.foregroundMuted,
        fontSize: fontSize?.sm ?? 13,
        marginBottom: 6,
      },
      actionRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
        marginTop: 8,
      },
      actionBtn: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
      },
      actionBtnRecommended: {
        borderColor: colors.accent,
      },
      actionLabel: {
        color: colors.foreground,
        fontSize: fontSize?.sm ?? 12,
      },
    }),
    [colors, compact, fontSize],
  );

  if (items.length === 0) {
    return (
      <View style={styles.card}>
        <Text style={styles.title}>{copy.inboxEmpty}</Text>
        <Text style={styles.meta}>
          {copy.noDecisions}
        </Text>
      </View>
    );
  }

  return (
    <View>
      {items.map((item) => (
        <View key={item.briefId} style={styles.card}>
          <Text style={styles.title}>
            {item.projectTitle} · {item.milestoneTitle}
          </Text>
          <Text style={styles.meta}>
            {copy.space} {item.spaceId} · {copy.baseline} {item.executionBaselineRevisionId} · {copy.manifest}{" "}
            {item.candidateManifestHash.slice(0, 10)}
          </Text>
          <Text style={styles.meta}>
            {copy.verified}: {item.passedArtifacts} {copy.passed} / {item.failedArtifacts} {copy.failed} /{" "}
            {item.unverifiedArtifacts} {copy.unverified} ({item.totalDurationMs}ms) · {copy.preview}{" "}
            {item.previewFresh ? copy.fresh : copy.stale}
          </Text>
          <View style={styles.actionRow}>
            {VERDICTS.map((verdict) => (
              <Pressable
                key={verdict}
                onPress={() => onDecide?.(item.briefId, verdict)}
                style={[
                  styles.actionBtn,
                  item.recommendedVerdict === verdict ? styles.actionBtnRecommended : null,
                ]}
              >
                <Text style={styles.actionLabel}>{copy[verdict]}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      ))}
    </View>
  );
}
