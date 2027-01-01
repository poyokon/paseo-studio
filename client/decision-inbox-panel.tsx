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

const VERDICT_LABELS: readonly { verdict: DecisionVerdict; label: string }[] = [
  { verdict: "ship", label: "Ship" },
  { verdict: "fix_now", label: "Fix Now" },
  { verdict: "ask", label: "Ask" },
  { verdict: "defer", label: "Defer" },
];

export function DecisionInboxPanel({
  items,
  onDecide,
  compact,
  colors,
  fontSize,
}: DecisionInboxPanelProps) {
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
        <Text style={styles.title}>Decision Inbox (0 pending)</Text>
        <Text style={styles.meta}>
          All Milestones are either running quietly under Orchestrator supervision or already delivered.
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
            Space {item.spaceId} · Baseline {item.executionBaselineRevisionId} · Manifest{" "}
            {item.candidateManifestHash.slice(0, 10)}
          </Text>
          <Text style={styles.meta}>
            Host-Verified Runner: {item.passedArtifacts} passed / {item.failedArtifacts} failed /{" "}
            {item.unverifiedArtifacts} unverified ({item.totalDurationMs}ms) · Preview{" "}
            {item.previewFresh ? "Fresh" : "Stale"}
          </Text>
          <View style={styles.actionRow}>
            {VERDICT_LABELS.map(({ verdict, label }) => (
              <Pressable
                key={verdict}
                onPress={() => onDecide?.(item.briefId, verdict)}
                style={[
                  styles.actionBtn,
                  item.recommendedVerdict === verdict ? styles.actionBtnRecommended : null,
                ]}
              >
                <Text style={styles.actionLabel}>{label}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      ))}
    </View>
  );
}
