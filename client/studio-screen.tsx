import {
  type PluginScreenProps,
  type PluginSidebarItemProps,
  useRpc,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  approveBriefRpc,
  bindProjectRepoRpc,
  type BotSummary,
  createProjectRpc,
  createSpaceBotRpc,
  createSpaceRpc,
  createSpaceTodoRpc,
  type DecisionInboxSummary,
  type DecisionVerdict,
  dispatchRealMilestoneRpc,
  freezeRevisionRpc,
  grantDeliveryAuthorizationRpc,
  listPendingBriefsRpc,
  listRealRunsRpc,
  listSpaceBotsRpc,
  listSpacesRpc,
  type PipelineProfile,
  readSpaceOverviewRpc,
  readStudioStatus,
  type RealRunSnapshotDto,
  saveDraftDocRpc,
  shipApprovedMergeRpc,
  type SpaceSummary,
  STUDIO_SCREEN_ID,
  type StudioStatus,
  toggleSpacePausedRpc,
} from "../shared/studio";
import { BUILTIN_ROLE_TEMPLATES } from "../shared/templates";
import { DecisionInboxPanel } from "./decision-inbox-panel";
import { GovernancePanel } from "./governance-panel";
import { PlanDesignPanel, type PlanDesignDocSummary } from "./plan-design-panel";

type StudioSurfaceId =
  | "control_tower"
  | "decision_inbox"
  | "plan_design"
  | "execution"
  | "governance";

interface SpaceOverviewState {
  projectId: string | null;
  projectTitle: string;
  latestRevisionId: string | null;
  executionBaselineRevisionId: string | null;
  milestones: Array<{
    id: string;
    seq: number;
    title: string;
    status: string;
    previewManifestHash: string | null;
  }>;
  documents: PlanDesignDocSummary[];
  repoBindings: Array<{
    id: string;
    repoSlug: string;
    localPath: string;
    defaultBranch: string;
    deliveryAdapter: string;
  }>;
  todos: Array<{ id: string; title: string; status: string }>;
  pendingDraftProposalCount: number;
  openAlertCount: number;
  activeWorktreeCount: number;
}

const SURFACES: readonly { id: StudioSurfaceId; label: string; description: string }[] = [
  {
    id: "control_tower",
    label: "Control Tower",
    description: "Create isolated Spaces, instantiate Bots, and monitor Space health.",
  },
  {
    id: "decision_inbox",
    label: "Decision Inbox",
    description: "Four-layer Decision Briefs awaiting human verdict (Ship / Fix Now / Ask / Defer).",
  },
  {
    id: "plan_design",
    label: "Plan & Design",
    description: "Create a Project, edit Project Documents, and atomically freeze ProjectRevision.",
  },
  {
    id: "execution",
    label: "Execution",
    description: "Orchestrator-managed Milestones, deterministic runner gates, and Decision Brief dispatch.",
  },
  {
    id: "governance",
    label: "Governance",
    description: "Space authority, pause/fault isolation, hard guardrails, templates, and Space-scoped Todos.",
  },
];

const PROFILES: readonly PipelineProfile[] = [
  "solo_autonomous",
  "team_governed",
  "fast_hotfix",
];

function slugify(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || `space-${Date.now()}`;
}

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
  const fetchBriefs = useRpc(listPendingBriefsRpc);
  const fetchOverview = useRpc(readSpaceOverviewRpc);
  const callCreateSpace = useRpc(createSpaceRpc);
  const callTogglePaused = useRpc(toggleSpacePausedRpc);
  const callCreateBot = useRpc(createSpaceBotRpc);
  const callCreateProject = useRpc(createProjectRpc);
  const callSaveDraftDoc = useRpc(saveDraftDocRpc);
  const callFreezeRevision = useRpc(freezeRevisionRpc);
  const callGrantDelivery = useRpc(grantDeliveryAuthorizationRpc);
  const callBindRepo = useRpc(bindProjectRepoRpc);
  const callDispatchReal = useRpc(dispatchRealMilestoneRpc);
  const fetchRealRuns = useRpc(listRealRunsRpc);
  const callShipMerge = useRpc(shipApprovedMergeRpc);
  const callApproveBrief = useRpc(approveBriefRpc);
  const callCreateTodo = useRpc(createSpaceTodoRpc);

  const [activeSurface, setActiveSurface] = useState<StudioSurfaceId>("control_tower");
  const [status, setStatus] = useState<StudioStatus | null>(null);
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null);
  const [bots, setBots] = useState<BotSummary[]>([]);
  const [pendingBriefs, setPendingBriefs] = useState<DecisionInboxSummary[]>([]);
  const [overview, setOverview] = useState<SpaceOverviewState | null>(null);
  const [realRuns, setRealRuns] = useState<RealRunSnapshotDto[]>([]);
  const [feedback, setFeedback] = useState<string | null>(null);
  const spaceReqSeqRef = useRef(0);

  // Interactive form inputs
  const [newSpaceName, setNewSpaceName] = useState("");
  const [newSpaceProfile, setNewSpaceProfile] = useState<PipelineProfile>("solo_autonomous");
  const [newBotName, setNewBotName] = useState("");
  const [newBotTemplateId, setNewBotTemplateId] = useState("orchestrator");
  const [newProjectTitle, setNewProjectTitle] = useState("");
  const [repoLocalPath, setRepoLocalPath] = useState("");
  const [repoDefaultBranch, setRepoDefaultBranch] = useState("main");
  const [agentProvider, setAgentProvider] = useState("codex/gpt-6-luna");
  const [agentModeId, setAgentModeId] = useState("auto");
  const [agentThinkingId, setAgentThinkingId] = useState("medium");
  const [draftDocContent, setDraftDocContent] = useState("");
  const [newTodoTitle, setNewTodoTitle] = useState("");

  const refreshSpace = useCallback(
    (spaceId: string | null) => {
      if (!spaceId) return Promise.resolve();
      const reqSeq = ++spaceReqSeqRef.current;
      return Promise.all([
        fetchBots({ spaceId, includeHidden: false }),
        fetchOverview({ spaceId }),
        fetchRealRuns({ spaceId }),
      ])
        .then(([botRes, overviewRes, runsRes]) => {
          if (reqSeq !== spaceReqSeqRef.current) return;
          setBots(botRes.bots);
          setOverview(overviewRes);
          setRealRuns(runsRes.runs);
        })
        .catch((error: unknown) => {
          if (reqSeq !== spaceReqSeqRef.current) return;
          setFeedback(error instanceof Error ? error.message : String(error));
        });
    },
    [fetchBots, fetchOverview, fetchRealRuns],
  );

  const refreshGlobal = useCallback(
    (preferredSpaceId?: string | null) => {
      return Promise.all([fetchStatus({}), fetchSpaces({}), fetchBriefs({})])
        .then(([snapshot, spaceList, briefList]) => {
          setStatus(snapshot);
          setSpaces(spaceList.spaces);
          setPendingBriefs(briefList.items);
          setSelectedSpaceId((prev) => preferredSpaceId ?? prev ?? spaceList.spaces[0]?.id ?? null);
        })
        .catch((error: unknown) => {
          setFeedback(error instanceof Error ? error.message : String(error));
        });
    },
    [fetchBriefs, fetchSpaces, fetchStatus],
  );

  useEffect(() => {
    void refreshGlobal();
  }, [refreshGlobal]);

  useEffect(() => {
    if (!selectedSpaceId) return;
    void refreshSpace(selectedSpaceId);
  }, [refreshSpace, selectedSpaceId]);

  const activeSpace = spaces.find((s) => s.id === selectedSpaceId) ?? null;
  const visibleBots = activeSpace ? bots : [];
  const visibleOverview = activeSpace ? overview : null;
  const visibleRealRuns = activeSpace ? realRuns : [];
  const hasRunningRealRun = visibleRealRuns.some((r) => r.status === "running");
  const currentSurface = SURFACES.find((item) => item.id === activeSurface) ?? SURFACES[0];

  useEffect(() => {
    if (!selectedSpaceId || !hasRunningRealRun) return;
    const timer = setInterval(() => {
      void Promise.all([refreshGlobal(selectedSpaceId), refreshSpace(selectedSpaceId)]);
    }, 3000);
    return () => clearInterval(timer);
  }, [hasRunningRealRun, refreshGlobal, refreshSpace, selectedSpaceId]);

  const handleCreateSpace = useCallback(() => {
    const trimmed = newSpaceName.trim();
    if (!trimmed) {
      setFeedback("Enter a Space name first.");
      return;
    }
    const slug = slugify(trimmed);
    void callCreateSpace({
      id: `space-${slug}`,
      slug,
      name: trimmed,
      isolationMode: "logical",
      defaultProfile: newSpaceProfile,
    })
      .then((created) => {
        setNewSpaceName("");
        setFeedback(`Created Space "${created.name}" (${created.defaultProfile}).`);
        return refreshGlobal(created.id);
      })
      .catch((error: unknown) => {
        setFeedback(error instanceof Error ? error.message : String(error));
      });
  }, [callCreateSpace, newSpaceName, newSpaceProfile, refreshGlobal]);

  const handleCreateBot = useCallback(() => {
    if (!activeSpace) return;
    const trimmed = newBotName.trim();
    if (!trimmed) {
      setFeedback("Enter a Bot name first.");
      return;
    }
    void callCreateBot({
      id: `bot-${slugify(trimmed)}-${Date.now().toString(36).slice(-4)}`,
      spaceId: activeSpace.id,
      name: trimmed,
      roleTemplateId: newBotTemplateId,
    })
      .then((created) => {
        setNewBotName("");
        setFeedback(`Instantiated Bot "${created.name}" (${created.provider}/${created.model}).`);
        return refreshSpace(activeSpace.id);
      })
      .catch((error: unknown) => {
        setFeedback(error instanceof Error ? error.message : String(error));
      });
  }, [activeSpace, callCreateBot, newBotName, newBotTemplateId, refreshSpace]);

  const handleTogglePaused = useCallback(() => {
    if (!activeSpace) return;
    void callTogglePaused({ spaceId: activeSpace.id, paused: !activeSpace.paused })
      .then((updated) => {
        setFeedback(`Space "${updated.name}" is now ${updated.paused ? "paused" : "operational"}.`);
        return Promise.all([refreshGlobal(updated.id), refreshSpace(updated.id)]);
      })
      .catch((error: unknown) => {
        setFeedback(error instanceof Error ? error.message : String(error));
      });
  }, [activeSpace, callTogglePaused, refreshGlobal, refreshSpace]);

  const handleCreateProject = useCallback(() => {
    if (!activeSpace) return;
    const trimmed = newProjectTitle.trim();
    if (!trimmed) {
      setFeedback("Enter a Project title first.");
      return;
    }
    void callCreateProject({
      id: `proj-${slugify(trimmed)}`,
      spaceId: activeSpace.id,
      title: trimmed,
      mode: activeSpace.defaultProfile === "fast_hotfix" ? "fast_hotfix" : "project",
    })
      .then((proj) => {
        setNewProjectTitle("");
        setFeedback(`Created Project "${proj.title}" in Plan & Design phase.`);
        return refreshSpace(activeSpace.id);
      })
      .catch((error: unknown) => {
        setFeedback(error instanceof Error ? error.message : String(error));
      });
  }, [activeSpace, callCreateProject, newProjectTitle, refreshSpace]);

  const handleSaveDraftDoc = useCallback(() => {
    if (!activeSpace || !visibleOverview?.projectId) {
      setFeedback("Create a Project first.");
      return;
    }
    const content = draftDocContent.trim();
    if (!content) {
      setFeedback("Enter architecture/spec content first.");
      return;
    }
    void callSaveDraftDoc({
      id: "doc-architecture",
      spaceId: activeSpace.id,
      projectId: visibleOverview.projectId,
      kind: "architecture",
      content,
    })
      .then((saved) => {
        setDraftDocContent("");
        setFeedback(`Saved draft ${saved.id} v${saved.version}.`);
        return refreshSpace(activeSpace.id);
      })
      .catch((error: unknown) => {
        setFeedback(error instanceof Error ? error.message : String(error));
      });
  }, [activeSpace, callSaveDraftDoc, draftDocContent, refreshSpace, visibleOverview]);

  const handleFreezeRevision = useCallback(() => {
    if (!activeSpace || !visibleOverview?.projectId) return;
    const isInitial = !visibleOverview.executionBaselineRevisionId;
    const revisionId = `rev-${Date.now().toString(36)}`;
    void callFreezeRevision({
      revisionId,
      spaceId: activeSpace.id,
      projectId: visibleOverview.projectId,
      revisionKind: isInitial ? "initial" : "normative",
      milestoneTitle: "Milestone 1 · Core Delivery",
      issueTitle: "Implement & verify frozen specification",
      frozenBy: "studio-operator",
    })
      .then((res) => {
        setFeedback(`Frozen immutable ProjectRevision ${res.revisionId} (#${res.revisionSeq}).`);
        return Promise.all([refreshGlobal(activeSpace.id), refreshSpace(activeSpace.id)]);
      })
      .catch((error: unknown) => {
        setFeedback(error instanceof Error ? error.message : String(error));
      });
  }, [activeSpace, callFreezeRevision, refreshGlobal, refreshSpace, visibleOverview]);

  const handleGrantDelivery = useCallback(() => {
    if (!activeSpace || !visibleOverview?.projectId) return;
    void callGrantDelivery({
      spaceId: activeSpace.id,
      projectId: visibleOverview.projectId,
      principalId: "studio-operator",
      ttlMinutes: 10,
    })
      .then((grant) => {
        setFeedback(`Issued explicit delivery grant ${grant.grantId} (expires ${grant.expiresAt}).`);
      })
      .catch((error: unknown) => {
        setFeedback(error instanceof Error ? error.message : String(error));
      });
  }, [activeSpace, callGrantDelivery, visibleOverview]);

  const handleBindRepo = useCallback(() => {
    if (!activeSpace || !visibleOverview?.projectId) return;
    const trimmed = repoLocalPath.trim();
    if (!trimmed) {
      setFeedback("Enter a local Git repository path first.");
      return;
    }
    const slug = trimmed.split("/").filter(Boolean).pop() ?? "primary-repo";
    void callBindRepo({
      id: "repo-primary",
      spaceId: activeSpace.id,
      projectId: visibleOverview.projectId,
      repoSlug: slug,
      localPath: trimmed,
      defaultBranch: repoDefaultBranch.trim() || "main",
      deliveryAdapter: "direct_merge",
    })
      .then((bound) => {
        setFeedback(`Bound Git repo "${bound.repoSlug}" (${bound.defaultBranch}).`);
        return refreshSpace(activeSpace.id);
      })
      .catch((error: unknown) => {
        setFeedback(error instanceof Error ? error.message : String(error));
      });
  }, [activeSpace, callBindRepo, refreshSpace, repoDefaultBranch, repoLocalPath, visibleOverview]);

  const handleDispatchReal = useCallback(
    (milestoneId: string) => {
      if (!activeSpace || !visibleOverview?.projectId) return;
      const normalizedMode = agentModeId.trim();
      const normalizedThinking = agentThinkingId.trim();
      void callDispatchReal({
        spaceId: activeSpace.id,
        projectId: visibleOverview.projectId,
        milestoneId,
        authorityUserId: "studio-operator",
        provider: agentProvider.trim() || "codex/gpt-6-luna",
        ...(normalizedMode ? { modeId: normalizedMode } : {}),
        ...(normalizedThinking ? { thinkingOptionId: normalizedThinking } : {}),
      })
        .then((run) => {
          setFeedback(
            `Dispatched real agent ${run.agentId ?? "pending"} in worktree branch ${run.branchName}.`,
          );
          return Promise.all([refreshGlobal(activeSpace.id), refreshSpace(activeSpace.id)]);
        })
        .catch((error: unknown) => {
          setFeedback(error instanceof Error ? error.message : String(error));
        });
    },
    [
      activeSpace,
      agentModeId,
      agentProvider,
      agentThinkingId,
      callDispatchReal,
      refreshGlobal,
      refreshSpace,
      visibleOverview,
    ],
  );

  const handleShipMerge = useCallback(
    (runId: string) => {
      if (!activeSpace) return;
      void callShipMerge({
        spaceId: activeSpace.id,
        runId,
        principalId: "studio-operator",
      })
        .then((res) => {
          setFeedback(
            res.delivered
              ? `Delivered merge ${res.mergedCommitSha?.slice(0, 12) ?? ""} (worktree cleaned: ${res.worktreeCleaned}${res.cleanupWarning ? `, warning: ${res.cleanupWarning}` : ""}).`
              : `Delivery blocked: ${res.reason}`,
          );
          return Promise.all([refreshGlobal(activeSpace.id), refreshSpace(activeSpace.id)]);
        })
        .catch((error: unknown) => {
          setFeedback(error instanceof Error ? error.message : String(error));
        });
    },
    [activeSpace, callShipMerge, refreshGlobal, refreshSpace],
  );

  const handleDecide = useCallback(
    (briefId: string, verdict: DecisionVerdict) => {
      const target = pendingBriefs.find((b) => b.briefId === briefId);
      if (!target) return;
      void callApproveBrief({
        spaceId: target.spaceId,
        briefId: target.briefId,
        expectedBaselineRevisionId: target.executionBaselineRevisionId,
        expectedPreviewManifestHash: target.candidateManifestHash,
        verdict,
        decidedBy: "studio-operator",
      })
        .then((res) => {
          setFeedback(
            res.approved
              ? `Decision recorded (${verdict}) for ${briefId}.`
              : `Decision rejected: ${res.reason}`,
          );
          const nextId = activeSpace?.id ?? null;
          return Promise.all([refreshGlobal(nextId), refreshSpace(nextId)]);
        })
        .catch((error: unknown) => {
          setFeedback(error instanceof Error ? error.message : String(error));
        });
    },
    [activeSpace, callApproveBrief, pendingBriefs, refreshGlobal, refreshSpace],
  );

  const handleCreateTodo = useCallback(() => {
    if (!activeSpace) return;
    const trimmed = newTodoTitle.trim();
    if (!trimmed) return;
    void callCreateTodo({
      id: `todo-${Date.now().toString(36)}`,
      spaceId: activeSpace.id,
      title: trimmed,
    })
      .then((todo) => {
        setNewTodoTitle("");
        setFeedback(`Added Space-scoped Todo "${todo.title}".`);
        return refreshSpace(activeSpace.id);
      })
      .catch((error: unknown) => {
        setFeedback(error instanceof Error ? error.message : String(error));
      });
  }, [activeSpace, callCreateTodo, newTodoTitle, refreshSpace]);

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
      header: { marginBottom: 14 },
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
      banner: {
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface1,
        marginBottom: 12,
      },
      bannerText: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.sm ?? 13,
      },
      tabRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
        marginBottom: 14,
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
        marginBottom: 6,
      },
      input: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface0,
        fontSize: theme.fontSize?.sm ?? 13,
        marginBottom: 8,
      },
      btnRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
        marginTop: 4,
      },
      primaryBtn: {
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      primaryBtnText: {
        color: theme.colors.accentForeground,
        fontSize: theme.fontSize?.sm ?? 13,
        fontWeight: "600" as const,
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
            : "Connecting to Paseo Studio runtime..."}
        </Text>
      </View>

      {feedback ? (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>{feedback}</Text>
        </View>
      ) : null}

      <View style={styles.tabRow}>
        {SURFACES.map((surface) => {
          const isActive = surface.id === activeSurface;
          const badge =
            surface.id === "decision_inbox" && pendingBriefs.length > 0
              ? ` (${pendingBriefs.length})`
              : "";
          return (
            <Pressable
              key={surface.id}
              onPress={() => setActiveSurface(surface.id)}
              style={[styles.tab, isActive ? styles.tabActive : null]}
            >
              <Text style={styles.tabLabel}>
                {surface.label}
                {badge}
              </Text>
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

      {activeSurface === "control_tower" ? (
        <View>
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Create Isolated Space</Text>
            <TextInput
              value={newSpaceName}
              onChangeText={setNewSpaceName}
              placeholder="Space name (e.g. Personal Lab)"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={styles.input}
            />
            <View style={styles.tabRow}>
              {PROFILES.map((profile) => (
                <Pressable
                  key={profile}
                  onPress={() => setNewSpaceProfile(profile)}
                  style={[styles.tab, newSpaceProfile === profile ? styles.tabActive : null]}
                >
                  <Text style={styles.tabLabel}>{profile}</Text>
                </Pressable>
              ))}
            </View>
            <View style={styles.btnRow}>
              <Pressable onPress={handleCreateSpace} style={styles.primaryBtn}>
                <Text style={styles.primaryBtnText}>+ Create Space</Text>
              </Pressable>
            </View>
          </View>

          {activeSpace ? (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>
                Space: {activeSpace.name} · Bots ({visibleBots.length})
              </Text>
              <Text style={styles.cardBody}>
                Authority Host: {activeSpace.authorityHostId} · Isolation: {activeSpace.isolationMode}
              </Text>
              {visibleBots.map((bot) => (
                <Text key={bot.id} style={styles.cardBody}>
                  • {bot.name} [{bot.kind}] — {bot.provider}/{bot.model} ({bot.thinkingOptionId})
                </Text>
              ))}
              <TextInput
                value={newBotName}
                onChangeText={setNewBotName}
                placeholder="New Bot name (e.g. Lead Orchestrator)"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={styles.input}
              />
              <View style={styles.tabRow}>
                {BUILTIN_ROLE_TEMPLATES.map((tpl) => (
                  <Pressable
                    key={tpl.id}
                    onPress={() => setNewBotTemplateId(tpl.id)}
                    style={[styles.tab, newBotTemplateId === tpl.id ? styles.tabActive : null]}
                  >
                    <Text style={styles.tabLabel}>{tpl.title}</Text>
                  </Pressable>
                ))}
              </View>
              <View style={styles.btnRow}>
                <Pressable onPress={handleCreateBot} style={styles.primaryBtn}>
                  <Text style={styles.primaryBtnText}>+ Instantiate Bot</Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </View>
      ) : null}

      {activeSurface === "plan_design" ? (
        <View>
          <PlanDesignPanel
            projectTitle={visibleOverview?.projectTitle ?? "New Project"}
            latestRevisionId={visibleOverview?.latestRevisionId ?? null}
            executionBaselineRevisionId={visibleOverview?.executionBaselineRevisionId ?? null}
            documents={visibleOverview?.documents ?? []}
            pendingDraftProposalCount={visibleOverview?.pendingDraftProposalCount ?? 0}
            compact={layout.compact}
            colors={panelColors}
            fontSize={theme.fontSize}
          />
          {activeSpace ? (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Plan & Design Controls</Text>
              {!visibleOverview?.projectId ? (
                <View>
                  <TextInput
                    value={newProjectTitle}
                    onChangeText={setNewProjectTitle}
                    placeholder="Project title"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={styles.input}
                  />
                  <View style={styles.btnRow}>
                    <Pressable onPress={handleCreateProject} style={styles.primaryBtn}>
                      <Text style={styles.primaryBtnText}>+ Create Project</Text>
                    </Pressable>
                  </View>
                </View>
              ) : (
                <View>
                  <TextInput
                    value={draftDocContent}
                    onChangeText={setDraftDocContent}
                    placeholder="Draft Architecture / Spec notes..."
                    placeholderTextColor={theme.colors.foregroundMuted}
                    multiline
                    style={styles.input}
                  />
                  <View style={styles.btnRow}>
                    <Pressable onPress={handleSaveDraftDoc} style={styles.primaryBtn}>
                      <Text style={styles.primaryBtnText}>Save Draft Document</Text>
                    </Pressable>
                    <Pressable onPress={handleFreezeRevision} style={styles.tab}>
                      <Text style={styles.tabLabel}>Freeze ProjectRevision</Text>
                    </Pressable>
                  </View>
                  <Text style={[styles.cardTitle, { marginTop: 12 }]}>
                    Bound Repositories ({visibleOverview.repoBindings.length})
                  </Text>
                  {visibleOverview.repoBindings.map((repo) => (
                    <Text key={repo.id} style={styles.cardBody}>
                      • {repo.repoSlug} ({repo.defaultBranch}, {repo.deliveryAdapter})
                    </Text>
                  ))}
                  <TextInput
                    value={repoLocalPath}
                    onChangeText={setRepoLocalPath}
                    placeholder="Local Git repository path"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={styles.input}
                  />
                  <TextInput
                    value={repoDefaultBranch}
                    onChangeText={setRepoDefaultBranch}
                    placeholder="Default branch (main)"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={styles.input}
                  />
                  <View style={styles.btnRow}>
                    <Pressable onPress={handleBindRepo} style={styles.tab}>
                      <Text style={styles.tabLabel}>Bind Git Repository</Text>
                    </Pressable>
                  </View>
                </View>
              )}
            </View>
          ) : null}
        </View>
      ) : null}

      {activeSurface === "execution" ? (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>
            {currentSurface?.label ?? "Execution"}
            {activeSpace ? ` · ${activeSpace.name}` : ""}
          </Text>
          <Text style={styles.cardBody}>
            {visibleOverview?.milestones.length
              ? `Active Project: ${visibleOverview.projectTitle} (Baseline ${visibleOverview.executionBaselineRevisionId ?? "unfrozen"})`
              : "Freeze a ProjectRevision in Plan & Design to populate Milestones."}
          </Text>
          <TextInput
            value={agentProvider}
            onChangeText={setAgentProvider}
            placeholder="Coding agent provider/model (e.g. codex/gpt-6-luna)"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={styles.input}
          />
          <TextInput
            value={agentModeId}
            onChangeText={setAgentModeId}
            placeholder="Agent permission mode (e.g. auto)"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={styles.input}
          />
          <TextInput
            value={agentThinkingId}
            onChangeText={setAgentThinkingId}
            placeholder="Reasoning level (e.g. medium / high)"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={styles.input}
          />
          {(visibleOverview?.milestones ?? []).map((ms) => (
            <View key={ms.id} style={styles.card}>
              <Text style={styles.cardTitle}>
                M{ms.seq}: {ms.title} [{ms.status}]
              </Text>
              <Text style={styles.cardBody}>
                Preview Manifest: {ms.previewManifestHash ? ms.previewManifestHash.slice(0, 12) : "not built"}
              </Text>
              <View style={styles.btnRow}>
                <Pressable
                  onPress={() => handleDispatchReal(ms.id)}
                  style={styles.primaryBtn}
                >
                  <Text style={styles.primaryBtnText}>
                    Dispatch Real Agent in Worktree
                  </Text>
                </Pressable>
              </View>
            </View>
          ))}
          {visibleRealRuns.map((run) => (
            <View key={run.runId} style={styles.card}>
              <Text style={styles.cardTitle}>
                Run {run.runId} [{run.stage}] · {run.provider}
              </Text>
              <Text style={styles.cardBody}>
                Branch: {run.branchName} · Commit: {run.candidateSha ? run.candidateSha.slice(0, 12) : "pending"}
              </Text>
              <Text style={styles.cardBody}>
                Preview: {run.previewUrl ?? "none"} · Changed files: {run.changedFiles.length}
              </Text>
              {run.error ? <Text style={styles.cardBody}>Error: {run.error}</Text> : null}
              {run.stage === "awaiting_decision" ? (
                <View style={styles.btnRow}>
                  <Pressable onPress={handleGrantDelivery} style={styles.tab}>
                    <Text style={styles.tabLabel}>Grant Delivery Auth</Text>
                  </Pressable>
                  <Pressable onPress={() => handleShipMerge(run.runId)} style={styles.primaryBtn}>
                    <Text style={styles.primaryBtnText}>
                      Ship Approved Merge & Clean Worktree
                    </Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          ))}
        </View>
      ) : null}

      {activeSurface === "decision_inbox" ? (
        <DecisionInboxPanel
          items={pendingBriefs}
          onDecide={handleDecide}
          compact={layout.compact}
          colors={panelColors}
          fontSize={theme.fontSize}
        />
      ) : null}

      {activeSurface === "governance" && activeSpace ? (
        <View>
          <GovernancePanel
            spaceName={activeSpace.name}
            authorityHostId={activeSpace.authorityHostId}
            isolationMode={activeSpace.isolationMode}
            profile={activeSpace.defaultProfile}
            paused={activeSpace.paused}
            faultCount={activeSpace.faultCount}
            guardrailRuleCount={5}
            openAlertCount={visibleOverview?.openAlertCount ?? 0}
            activeWorktreeCount={visibleOverview?.activeWorktreeCount ?? 0}
            compact={layout.compact}
            colors={panelColors}
            fontSize={theme.fontSize}
          />
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Space Controls & Scoped Todos</Text>
            <View style={styles.btnRow}>
              <Pressable onPress={handleTogglePaused} style={styles.tab}>
                <Text style={styles.tabLabel}>
                  {activeSpace.paused ? "Resume Space" : "Pause Space (Fault Isolation)"}
                </Text>
              </Pressable>
            </View>
            <TextInput
              value={newTodoTitle}
              onChangeText={setNewTodoTitle}
              placeholder="Add Space-scoped Todo..."
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[styles.input, { marginTop: 10 }]}
            />
            <View style={styles.btnRow}>
              <Pressable onPress={handleCreateTodo} style={styles.primaryBtn}>
                <Text style={styles.primaryBtnText}>+ Add Todo</Text>
              </Pressable>
            </View>
            {(visibleOverview?.todos ?? []).map((todo) => (
              <Text key={todo.id} style={styles.cardBody}>
                • [{todo.status}] {todo.title}
              </Text>
            ))}
          </View>
        </View>
      ) : null}
    </ScrollView>
  );
}
