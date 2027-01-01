import {
  type PluginScreenProps,
  type PluginSidebarItemProps,
  useRpc,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  type BotSummary,
  listSpaceBotsRpc,
  listSpacesRpc,
  readStudioStatus,
  type SpaceSummary,
  STUDIO_SCREEN_ID,
  type StudioStatus,
} from "../shared/studio";
import { BUILTIN_ROLE_TEMPLATES } from "../shared/templates";
import { DecisionInboxPanel } from "./decision-inbox-panel";
import { GovernancePanel } from "./governance-panel";
import { PlanDesignPanel } from "./plan-design-panel";

type StudioSurfaceId =
  | "control_tower"
  | "decision_inbox"
  | "plan_design"
  | "execution"
  | "governance";

const SURFACES: readonly { id: StudioSurfaceId; label: string; description: string }[] = [
  {
    id: "control_tower",
    label: "Control Tower",
    description: "Read-only cross-space health summary and isolated Space switcher.",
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
    description: "Space authority, Bot identities, role templates, fail-closed tool gates, and lint budgets.",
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
  const fetchSpaces = useRpc(listSpacesRpc);
  const fetchBots = useRpc(listSpaceBotsRpc);

  const [activeSurface, setActiveSurface] = useState<StudioSurfaceId>("control_tower");
  const [status, setStatus] = useState<StudioStatus | null>(null);
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null);
  const [bots, setBots] = useState<BotSummary[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([fetchStatus({}), fetchSpaces({})])
      .then(([snapshot, spaceList]) => {
        if (cancelled) return;
        setStatus(snapshot);
        setSpaces(spaceList.spaces);
        setSelectedSpaceId((prev) => prev ?? spaceList.spaces[0]?.id ?? null);
        setErrorMessage(null);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setErrorMessage(error instanceof Error ? error.message : String(error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [fetchStatus, fetchSpaces]);

  useEffect(() => {
    if (!selectedSpaceId) return;
    let cancelled = false;
    fetchBots({ spaceId: selectedSpaceId, includeHidden: false })
      .then((res) => {
        if (!cancelled) setBots(res.bots);
      })
      .catch(() => {
        if (!cancelled) setBots([]);
      });
    return () => {
      cancelled = true;
    };
  }, [fetchBots, selectedSpaceId]);

  const currentSurface = SURFACES.find((item) => item.id === activeSurface) ?? SURFACES[0];
  const activeSpace = spaces.find((s) => s.id === selectedSpaceId) ?? null;
  const visibleBots = activeSpace ? bots : [];

  const panelColors = useMemo(
    () => ({
      surface1: theme.colors.surface1,
      surface2: theme.colors.surface2,
      border: theme.colors.border,
      foreground: theme.colors.foreground,
      foregroundMuted: theme.colors.foregroundMuted,
      accent: theme.colors.accent,
    }),
    [theme],
  );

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
        marginBottom: 4,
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

      {spaces.length > 0 ? (
        <View style={styles.tabRow}>
          {spaces.map((space) => {
            const selected = space.id === selectedSpaceId;
            return (
              <Pressable
                key={space.id}
                onPress={() => setSelectedSpaceId(space.id)}
                style={[styles.tab, selected ? styles.tabActive : null]}
              >
                <Text style={styles.tabLabel}>
                  {space.name} ({space.paused ? "paused" : space.defaultProfile})
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {activeSurface === "decision_inbox" ? (
        <DecisionInboxPanel
          items={[]}
          compact={layout.compact}
          colors={panelColors}
          fontSize={theme.fontSize}
        />
      ) : null}

      {activeSurface === "plan_design" ? (
        <PlanDesignPanel
          projectTitle={activeSpace ? `${activeSpace.name} Project` : "New Project"}
          latestRevisionId={null}
          executionBaselineRevisionId={null}
          documents={[]}
          pendingDraftProposalCount={0}
          compact={layout.compact}
          colors={panelColors}
          fontSize={theme.fontSize}
        />
      ) : null}

      {activeSurface === "governance" && activeSpace ? (
        <GovernancePanel
          spaceName={activeSpace.name}
          authorityHostId={activeSpace.authorityHostId}
          isolationMode={activeSpace.isolationMode}
          profile={activeSpace.defaultProfile}
          paused={activeSpace.paused}
          faultCount={activeSpace.faultCount}
          guardrailRuleCount={5}
          openAlertCount={0}
          activeWorktreeCount={0}
          compact={layout.compact}
          colors={panelColors}
          fontSize={theme.fontSize}
        />
      ) : null}

      {activeSurface === "control_tower" || activeSurface === "execution" ? (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>
            {currentSurface?.label ?? "Control Tower"}
            {activeSpace ? ` · ${activeSpace.name}` : ""}
          </Text>
          <Text style={styles.cardBody}>{currentSurface?.description}</Text>
          {activeSpace ? (
            <Text style={styles.cardBody}>
              Authority Host: {activeSpace.authorityHostId} · Isolation: {activeSpace.isolationMode} · Bots: {visibleBots.length}
            </Text>
          ) : (
            <Text style={styles.cardBody}>
              No Spaces configured yet. Create an isolated Space to instantiate Orchestrator and Specialist Bots.
            </Text>
          )}
          {visibleBots.map((bot) => (
            <Text key={bot.id} style={styles.cardBody}>
              • {bot.name} [{bot.kind}] — {bot.provider}/{bot.model} ({bot.thinkingOptionId})
            </Text>
          ))}
        </View>
      ) : null}

      {activeSurface === "governance" ? (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Shared Role Templates ({BUILTIN_ROLE_TEMPLATES.length})</Text>
          {BUILTIN_ROLE_TEMPLATES.map((tpl) => (
            <Text key={tpl.id} style={styles.cardBody}>
              • {tpl.title} ({tpl.kind}) — {tpl.defaultProvider}/{tpl.defaultModel}
            </Text>
          ))}
        </View>
      ) : null}
    </ScrollView>
  );
}
