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

export interface PlanDesignCrossCheckSummary {
  id: string;
  reviewerAModel: string;
  reviewerBModel: string;
  dualModelVerified: boolean;
  verdict: "ready_to_freeze" | "needs_revision";
  findingCount: number;
  createdAt: string;
}

export interface PlanDesignPanelProps {
  projectTitle: string;
  latestRevisionId: string | null;
  executionBaselineRevisionId: string | null;
  documents: readonly PlanDesignDocSummary[];
  draftProposals: readonly PlanDesignProposalSummary[];
  crossChecks: readonly PlanDesignCrossCheckSummary[];
  pendingDraftProposalCount: number;
  onReviewProposal?: (proposalId: string, decision: "accept" | "reject") => void;
  onRunCrossCheck?: () => void;
  onExportDoc?: (docId: string, docVersion: number, kind: string) => void;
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
  crossChecks,
  pendingDraftProposalCount,
  onReviewProposal,
  onRunCrossCheck,
  onExportDoc,
  leftPaneChat,
  compact,
  colors,
  fontSize,
}: PlanDesignPanelProps) {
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
        <Text style={styles.heading}>Co-Creation Room · {projectTitle}</Text>
        <Text style={styles.meta}>
          Latest Revision: {latestRevisionId ?? "unfrozen"} · Execution Baseline:{" "}
          {executionBaselineRevisionId ?? "unfrozen"}
        </Text>
        {leftPaneChat ?? (
          <Text style={styles.meta}>
            100% Human-in-the-loop room: co-create specifications with your Space Bot, review draft
            proposals, run dual-model cross-check, and freeze ProjectRevision before delegating execution.
          </Text>
        )}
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
          <View style={styles.subCard}>
            <Text style={styles.meta}>{activeDoc.contentPreview}</Text>
            {onExportDoc ? (
              <View style={styles.pillRow}>
                <Pressable
                  onPress={() => onExportDoc(activeDoc.id, activeDoc.version, activeDoc.kind)}
                  style={styles.pill}
                >
                  <Text style={styles.pillText}>Export Public Doc to Repo docs/</Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        ) : (
          <Text style={styles.meta}>No draft documents yet.</Text>
        )}

        <Text style={styles.heading}>
          Pending Draft Proposals ({pendingDraftProposalCount})
        </Text>
        {pendingProposals.length === 0 ? (
          <Text style={styles.meta}>No pending repo drift or Bot co-creation proposals.</Text>
        ) : (
          pendingProposals.map((prop) => (
            <View key={prop.id} style={styles.subCard}>
              <Text style={styles.meta}>
                [{prop.docKind}] from {prop.source} ({prop.sourceRef})
              </Text>
              <Text style={styles.meta}>{prop.proposedContentPreview}</Text>
              {onReviewProposal ? (
                <View style={styles.pillRow}>
                  <Pressable
                    onPress={() => onReviewProposal(prop.id, "accept")}
                    style={[styles.pill, styles.pillActive]}
                  >
                    <Text style={styles.pillText}>Accept into Draft</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => onReviewProposal(prop.id, "reject")}
                    style={styles.pill}
                  >
                    <Text style={styles.pillText}>Reject</Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          ))
        )}

        <Text style={styles.heading}>Pre-Freeze Dual Cross-Check ({crossChecks.length})</Text>
        {onRunCrossCheck ? (
          <View style={styles.pillRow}>
            <Pressable onPress={onRunCrossCheck} style={styles.pill}>
              <Text style={styles.pillText}>Run Dual-Model Cross-Check</Text>
            </Pressable>
          </View>
        ) : null}
        {crossChecks.slice(0, 3).map((xc) => (
          <Text key={xc.id} style={styles.meta}>
            • {xc.verdict} ({xc.dualModelVerified ? "dual-model" : "single-model"}) ·{" "}
            {xc.findingCount} finding(s) [{xc.reviewerAModel} + {xc.reviewerBModel}]
          </Text>
        ))}
      </View>
    </View>
  );
}
