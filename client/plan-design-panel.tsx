import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";

export interface PlanDesignDocSummary {
  id: string;
  kind: string;
  version: number;
  status: string;
  contentPreview: string;
}

export interface PlanDesignPanelProps {
  projectTitle: string;
  latestRevisionId: string | null;
  executionBaselineRevisionId: string | null;
  documents: readonly PlanDesignDocSummary[];
  pendingDraftProposalCount: number;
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

export function PlanDesignPanel({
  projectTitle,
  latestRevisionId,
  executionBaselineRevisionId,
  documents,
  pendingDraftProposalCount,
  compact,
  colors,
  fontSize,
}: PlanDesignPanelProps) {
  const [selectedDocId, setSelectedDocId] = useState<string | null>(documents[0]?.id ?? null);
  const activeDoc =
    documents.find((d) => d.id === selectedDocId) ?? documents[0] ?? null;

  const styles = useMemo(
    () => ({
      container: {
        flexDirection: compact ? ("column" as const) : ("row" as const),
        gap: 12,
      },
      pane: {
        flex: 1,
        padding: 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      },
      heading: {
        color: colors.foreground,
        fontSize: fontSize?.base ?? 15,
        fontWeight: "600" as const,
        marginBottom: 6,
      },
      meta: {
        color: colors.foregroundMuted,
        fontSize: fontSize?.sm ?? 13,
        marginBottom: 8,
      },
      pillRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
        marginBottom: 10,
      },
      pill: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
      },
      pillActive: {
        borderColor: colors.accent,
      },
      pillText: {
        color: colors.foreground,
        fontSize: fontSize?.sm ?? 12,
      },
    }),
    [colors, compact, fontSize],
  );

  return (
    <View style={styles.container}>
      <View style={styles.pane}>
        <Text style={styles.heading}>Plan & Design · {projectTitle}</Text>
        <Text style={styles.meta}>
          Latest Revision: {latestRevisionId ?? "unfrozen"} · Execution Baseline:{" "}
          {executionBaselineRevisionId ?? "unfrozen"}
        </Text>
        <Text style={styles.meta}>
          Pending repo drift / learning proposals: {pendingDraftProposalCount}
        </Text>
        <Text style={styles.meta}>
          100% Human-in-the-loop room: finalize documents, run dual-agent cross-check, and freeze
          an immutable ProjectRevision before delegating execution to the Orchestrator.
        </Text>
      </View>

      <View style={styles.pane}>
        <Text style={styles.heading}>Project Documents ({documents.length})</Text>
        <View style={styles.pillRow}>
          {documents.map((doc) => {
            const active = activeDoc?.id === doc.id;
            return (
              <Pressable
                key={doc.id}
                onPress={() => setSelectedDocId(doc.id)}
                style={[styles.pill, active ? styles.pillActive : null]}
              >
                <Text style={styles.pillText}>
                  {doc.kind} v{doc.version} ({doc.status})
                </Text>
              </Pressable>
            );
          })}
        </View>
        {activeDoc ? (
          <Text style={styles.meta}>{activeDoc.contentPreview}</Text>
        ) : (
          <Text style={styles.meta}>No draft documents yet.</Text>
        )}
      </View>
    </View>
  );
}
