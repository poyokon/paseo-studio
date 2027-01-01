import { useStudioCopy } from "./language";
import { type ReactNode, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";

export interface PlanDesignDocSummary {
  id: string;
  kind: string;
  version: number;
  status: string;
  contentPreview: string;
}

export interface PlanDesignProposalSummary {
  id: string;
  docKind: string;
  source: string;
  sourceRef: string;
  proposedContentPreview: string;
  status: string;
}

export interface PlanDesignPanelProps {
  projectTitle: string;
  latestRevisionId: string | null;
  executionBaselineRevisionId: string | null;
  documents: readonly PlanDesignDocSummary[];
  draftProposals: readonly PlanDesignProposalSummary[];
  pendingDraftProposalCount: number;
  onReviewProposal?: (proposalId: string, decision: "accept" | "reject") => void;
  leftPaneChat?: ReactNode;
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
  draftProposals,
  pendingDraftProposalCount,
  onReviewProposal,
  leftPaneChat,
  compact,
  colors,
  fontSize,
}: PlanDesignPanelProps) {
  const copy = useStudioCopy();
  const [selectedDocId, setSelectedDocId] = useState<string | null>(documents[0]?.id ?? null);
  const activeDoc =
    documents.find((d) => d.id === selectedDocId) ?? documents[0] ?? null;
  const pendingProposals = draftProposals.filter((p) => p.status === "pending");

  const styles = useMemo(
    () => ({
      container: {
        flexDirection: compact ? ("column" as const) : ("row" as const),
        gap: 12,
        marginBottom: 12,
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
      subCard: {
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
        marginBottom: 8,
      },
    }),
    [colors, compact, fontSize],
  );

  return (
    <View style={styles.container}>
      <View style={styles.pane}>
        <Text style={styles.heading}>{copy.room} · {projectTitle}</Text>
        <Text style={styles.meta}>
          {copy.latestRevision}: {latestRevisionId ?? copy.unfrozen} · {copy.baseline}:{" "}
          {executionBaselineRevisionId ?? copy.unfrozen}
        </Text>
        {leftPaneChat ?? (
          <Text style={styles.meta}>
            {copy.roomHelp}
          </Text>
        )}
      </View>

      <View style={styles.pane}>
        <Text style={styles.heading}>{copy.documents} ({documents.length})</Text>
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
                  {copy.label(doc.kind)} v{doc.version} ({copy.label(doc.status)})
                </Text>
              </Pressable>
            );
          })}
        </View>
        {activeDoc ? (
          <View style={styles.subCard}>
            <Text style={styles.meta}>{activeDoc.contentPreview}</Text>
          </View>
        ) : (
          <Text style={styles.meta}>{copy.noDocuments}</Text>
        )}

        <Text style={styles.heading}>
          {copy.proposals} ({pendingDraftProposalCount})
        </Text>
        {pendingProposals.length === 0 ? (
          <Text style={styles.meta}>{copy.noProposals}</Text>
        ) : (
          pendingProposals.map((prop) => (
            <View key={prop.id} style={styles.subCard}>
              <Text style={styles.meta}>
                [{copy.label(prop.docKind)}] {copy.source}: {copy.label(prop.source)} ({prop.sourceRef})
              </Text>
              <Text style={styles.meta}>{prop.proposedContentPreview}</Text>
              {onReviewProposal ? (
                <View style={styles.pillRow}>
                  <Pressable
                    onPress={() => onReviewProposal(prop.id, "accept")}
                    style={[styles.pill, styles.pillActive]}
                  >
                    <Text style={styles.pillText}>{copy.accept}</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => onReviewProposal(prop.id, "reject")}
                    style={styles.pill}
                  >
                    <Text style={styles.pillText}>{copy.reject}</Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          ))
        )}

      </View>
    </View>
  );
}
