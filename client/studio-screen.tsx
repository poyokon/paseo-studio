import {
  type PluginScreenProps,
  type PluginSidebarItemProps,
  useRpc,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  readStudioStatus,
  STUDIO_SCREEN_ID,
  type StudioStatus,
} from "../shared/studio";

type StudioSurfaceId =
  | "control_tower"
  | "plan_design"
  | "execution"
  | "decision_inbox"
  | "governance";

const SURFACES: readonly { id: StudioSurfaceId; label: string; description: string }[] = [
  {
    id: "control_tower",
    label: "Control Tower",
    description: "Read-only cross-space health summary and active project overview.",
  },
  {
    id: "decision_inbox",
    label: "Decision Inbox",
    description: "Four-layer Decision Briefs awaiting human verdict (fix / ask / defer / ship).",
  },
  {
    id: "plan_design",
    label: "Plan & Design",
    description: "Human-in-the-loop Project Documents, task trees, and atomic revision freezing.",
  },
  {
    id: "execution",
    label: "Execution",
    description: "Orchestrator-managed Milestone pipelines with on-demand read-only drilldown.",
  },
  {
    id: "governance",
    label: "Governance",
    description: "Space authority, pipeline profiles, architectural lint rules, and verification budgets.",
  },
];

export function StudioSidebarItem({ openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Layers"
      label="Studio"
      onPress={() => openScreen({ screenId: STUDIO_SCREEN_ID })}
    />
  );
}

export function StudioWorkbenchScreen({ theme, layout }: PluginScreenProps) {
  const fetchStatus = useRpc(readStudioStatus);
  const [activeSurface, setActiveSurface] = useState<StudioSurfaceId>("control_tower");
  const [status, setStatus] = useState<StudioStatus | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchStatus({})
      .then((snapshot) => {
        if (!cancelled) {
          setStatus(snapshot);
          setErrorMessage(null);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setErrorMessage(error instanceof Error ? error.message : String(error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [fetchStatus]);

  const currentSurface =
    SURFACES.find((item) => item.id === activeSurface) ?? SURFACES[0];

  const styles = useMemo(
    () => ({
      root: {
        flex: 1,
        backgroundColor: theme.colors.surface0,
        padding: layout.compact ? 14 : 24,
      },
      header: {
        marginBottom: 16,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.xl ?? (layout.compact ? 20 : 24),
        fontWeight: "600" as const,
      },
      subtitle: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.sm ?? 13,
        marginTop: 4,
      },
      tabRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
        marginBottom: 16,
      },
      tab: {
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      tabActive: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface2,
      },
      tabLabel: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.sm ?? 13,
      },
      card: {
        padding: 16,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        marginBottom: 12,
      },
      cardTitle: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.base ?? 15,
        fontWeight: "600" as const,
        marginBottom: 6,
      },
      cardBody: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.sm ?? 13,
      },
    }),
    [theme, layout.compact],
  );

  return (
    <ScrollView style={styles.root}>
      <View style={styles.header}>
        <Text style={styles.title}>Paseo Studio</Text>
        <Text style={styles.subtitle}>
          {status
            ? `Host ${status.hostId} · Schema v${status.schemaVersion} · Spaces ${status.spaceCount} · Active Runs ${status.activeRunCount} · Pending Briefs ${status.pendingBriefCount}`
            : errorMessage
              ? `Runtime unavailable: ${errorMessage}`
              : "Connecting to Paseo Studio runtime..."}
        </Text>
      </View>

      <View style={styles.tabRow}>
        {SURFACES.map((surface) => {
          const isActive = surface.id === activeSurface;
          return (
            <Pressable
              key={surface.id}
              onPress={() => setActiveSurface(surface.id)}
              style={[styles.tab, isActive ? styles.tabActive : null]}
            >
              <Text style={styles.tabLabel}>{surface.label}</Text>
            </Pressable>
          );
        })}
      </View>

      {currentSurface ? (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>{currentSurface.label}</Text>
          <Text style={styles.cardBody}>{currentSurface.description}</Text>
        </View>
      ) : null}
    </ScrollView>
  );
}
