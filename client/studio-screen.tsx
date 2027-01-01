import { ui } from "./ui/tokens";
import {
  type PluginScreenProps,
  type PluginSidebarItemProps,
  useRpc,
} from "@getpaseo/plugin/client";
import { Icon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useStudioCopy, type StudioCopy } from "./language";
import { PaneSize, paneSize } from "./ui/pane-size";
import { useReducer, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  approveBriefRpc,
  bindProjectRepoRpc,
  type BotMessageViewDto,
  type ThreadTask,
  type SessionUsage,
  type BotSummary,
  type BotThreadSummaryDto,
  createBotThreadRpc,
  createProjectRpc,
  createSpaceBotRpc,
  createSpaceRpc,
  createSpaceTodoRpc,
  type DecisionInboxSummary,
  type DecisionVerdict,
  delegateBotTaskRpc,
  dispatchRealMilestoneRpc,
  freezeRevisionRpc,
  grantDeliveryAuthorizationRpc,
  handoffBotThreadRpc,
  listBotThreadsRpc,
  listDelegationsRpc,
  listPendingBriefsRpc,
  listRealRunsRpc,
  listSpaceBotsRpc,
  listSpacesRpc,
  type PipelineProfile,
  readBotThreadRpc,
  readSpaceOverviewRpc,
  readStudioStatus,
  type RealRunSnapshotDto,
  reviewDraftProposalRpc,
  saveDraftDocRpc,
  sendBotChatMessageRpc,
  shipApprovedMergeRpc,
  type SpaceSummary,
  STUDIO_SCREEN_ID,
  type StudioStatus,
  toggleSpacePausedRpc,
} from "../shared/studio";
import { BUILTIN_ROLE_TEMPLATES } from "../shared/templates";
import { BotChatPanel } from "./bot-chat-panel";
import { DecisionInboxPanel } from "./decision-inbox-panel";
import { GovernancePanel } from "./governance-panel";
import {
  type PlanDesignDocSummary,
  PlanDesignPanel,
  type PlanDesignProposalSummary,
} from "./plan-design-panel";

type Notice = (copy: StudioCopy) => string;

type StudioSurfaceId =
  | "control_tower"
  | "bot_chat"
  | "plan_design"
  | "execution"
  | "decision_inbox"
  | "governance";

type DocKindOption = "overview" | "architecture" | "adr" | "lint_contract" | "acceptance";

const DOC_KINDS: readonly DocKindOption[] = [
  "overview",
  "architecture",
  "adr",
  "lint_contract",
  "acceptance",
];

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
  draftProposals: PlanDesignProposalSummary[];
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

const surfaceIcons: Record<StudioSurfaceId, string> = {
  control_tower: "LayoutGrid",
  bot_chat: "MessagesSquare",
  plan_design: "NotebookPen",
  execution: "Play",
  decision_inbox: "Inbox",
  governance: "Settings2",
};

const SURFACES: readonly StudioSurfaceId[] = [
  "control_tower",
  "bot_chat",
  "plan_design",
  "execution",
  "decision_inbox",
  "governance",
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
  const copy = useStudioCopy();
  return (
    <SidebarRow
      icon="Layers"
      label={copy.sidebar}
      onPress={() => openScreen({ screenId: STUDIO_SCREEN_ID })}
    />
  );
}

export function StudioWorkbenchScreen({ theme, layout }: PluginScreenProps) {
  const copy = useStudioCopy();
  const { label, zh } = copy;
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
  const callCreateThread = useRpc(createBotThreadRpc);
  const fetchThreads = useRpc(listBotThreadsRpc);
  const fetchThreadDetail = useRpc(readBotThreadRpc);
  const callSendChat = useRpc(sendBotChatMessageRpc);
  const callHandoffThread = useRpc(handoffBotThreadRpc);
  const callDelegateTask = useRpc(delegateBotTaskRpc);
  const fetchDelegations = useRpc(listDelegationsRpc);
  const callReviewProposal = useRpc(reviewDraftProposalRpc);

  const [chatBounds, setChatBounds] = useState({width:0,height:0});
  const [setup, setSetup] = useState<"space" | "bot" | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  const [activeSurface, setActiveSurface] = useState<StudioSurfaceId>("control_tower");
  const [status, setStatus] = useState<StudioStatus | null>(null);
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null);
  const [bots, setBots] = useState<BotSummary[]>([]);
  const [pendingBriefs, setPendingBriefs] = useState<DecisionInboxSummary[]>([]);
  const [overview, setOverview] = useState<SpaceOverviewState | null>(null);
  const [realRuns, setRealRuns] = useState<RealRunSnapshotDto[]>([]);
  const [threads, setThreads] = useState<BotThreadSummaryDto[]>([]);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [activeThreadDetail, setActiveThreadDetail] = useState<BotThreadSummaryDto | null>(null);
  const [usage, setUsage] = useState<SessionUsage>();
  const [threadTasks, setThreadTasks] = useState<ThreadTask[]>([]);
  const [threadMessages, setThreadMessages] = useState<BotMessageViewDto[]>([]);
  const [delegations, setDelegations] = useState<
    Array<{
      id: string;
      fromBotId: string;
      toBotId: string;
      title: string;
      status: string;
      receiptSummary: string | null;
      updatedAt: string;
    }>
  >([]);
  // Keep notices in the current language even when an RPC spans a locale change.
  const [feedback, setFeedback] = useReducer(
    (_: Notice | null, notice: Notice) => notice,
    null,
  );
  const currentThread = useRef<string | null>(null);
  const currentSpace = useRef<string | null>(null);
  const spaceReqSeqRef = useRef(0);
  const threadReqSeqRef = useRef(0);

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
  const [draftDocKind, setDraftDocKind] = useState<DocKindOption>("architecture");
  const [draftDocContent, setDraftDocContent] = useState("");
  const [newTodoTitle, setNewTodoTitle] = useState("");

  const refreshThread = useCallback(
    (spaceId: string | null, threadId: string | null) => {
      if (!spaceId || !threadId || spaceId !== currentSpace.current) return Promise.resolve();
      const seq = ++threadReqSeqRef.current;
      return fetchThreadDetail({ spaceId, threadId })
        .then((res) => {
          if (seq !== threadReqSeqRef.current) return;
          setActiveThreadDetail(res.thread);
          setThreadMessages(res.messages);
          setThreadTasks(res.tasks);
          setUsage(res.usage);
        })
        .catch((error: unknown) => {
          if (seq !== threadReqSeqRef.current) return;
          setFeedback((lang) => lang.error(error));
        });
    },
    [fetchThreadDetail],
  );

  const refreshSpace = useCallback(
    (spaceId: string | null) => {
      if (!spaceId || spaceId !== currentSpace.current) return Promise.resolve();
      const reqSeq = ++spaceReqSeqRef.current;
      return Promise.all([
        fetchBots({ spaceId, includeHidden: false }),
        fetchOverview({ spaceId }),
        fetchRealRuns({ spaceId }),
        fetchThreads({ spaceId }),
        fetchDelegations({ spaceId }),
      ])
        .then(([botRes, overviewRes, runsRes, threadsRes, delRes]) => {
          if (reqSeq !== spaceReqSeqRef.current) return;
          setBots(botRes.bots);
          setOverview(overviewRes);
          setRealRuns(runsRes.runs);
          setThreads(threadsRes.threads);
          setDelegations(delRes.delegations);
          setSelectedThreadId((prev) =>
            prev && threadsRes.threads.some((t) => t.threadId === prev)
              ? prev
              : (threadsRes.threads.find(t => t.projectId === overviewRes.projectId)?.threadId
                  ?? threadsRes.threads[0]?.threadId ?? null),
          );
        })
        .catch((error: unknown) => {
          if (reqSeq !== spaceReqSeqRef.current) return;
          setFeedback((lang) => lang.error(error));
        });
    },
    [fetchBots, fetchDelegations, fetchOverview, fetchRealRuns, fetchThreads],
  );

  const refreshGlobal = useCallback(
    () => {
      return Promise.all([fetchStatus({}), fetchSpaces({}), fetchBriefs({})])
        .then(([snapshot, spaceList, briefList]) => {
          setStatus(snapshot);
          setSpaces(spaceList.spaces);
          setPendingBriefs(briefList.items);
          setSelectedSpaceId((prev) => prev ?? spaceList.spaces[0]?.id ?? null);
        })
        .catch((error: unknown) => {
          setFeedback((lang) => lang.error(error));
        });
    },
    [fetchBriefs, fetchSpaces, fetchStatus],
  );

  useEffect(() => {
    void refreshGlobal();
  }, [refreshGlobal]);

  useEffect(() => {
    currentSpace.current = selectedSpaceId;
    if (!selectedSpaceId) return;
    void refreshSpace(selectedSpaceId);
  }, [refreshSpace, selectedSpaceId]);

  useEffect(() => {
    currentThread.current = selectedThreadId;
    if (!selectedSpaceId || !selectedThreadId) return;
    void refreshThread(selectedSpaceId, selectedThreadId);
  }, [refreshThread, selectedSpaceId, selectedThreadId]);

  const activeSpace = spaces.find((s) => s.id === selectedSpaceId) ?? null;
  const visibleBots = activeSpace ? bots : [];
  const visibleOverview = activeSpace ? overview : null;
  const visibleRealRuns = activeSpace ? realRuns : [];
  const visibleThreads = activeSpace ? threads : [];
  const visibleDelegations = activeSpace ? delegations : [];
  const visibleActiveThread =
    activeSpace &&
    activeThreadDetail?.threadId === selectedThreadId &&
    activeThreadDetail?.spaceId === activeSpace.id
      ? activeThreadDetail
      : null;
  const visibleThreadMessages = visibleActiveThread ? threadMessages : [];

  // Plan & Design co-creation only binds threads of the current project so studio-doc proposals never get lost.
  const planProjectId = visibleOverview?.projectId ?? null;
  const planThreads = planProjectId
    ? visibleThreads.filter((t) => t.projectId === planProjectId)
    : [];
  const planSelectedThreadId =
    selectedThreadId && planThreads.some((t) => t.threadId === selectedThreadId)
      ? selectedThreadId
      : null;
  const planActiveThread = planSelectedThreadId ? visibleActiveThread : null;
  const planThreadMessages = planActiveThread ? visibleThreadMessages : [];

  const handleSelectSpace = useCallback((spaceId: string) => {
    setShowDetails(false);
    setSetup(null);
    if (spaceId === selectedSpaceId) return;
    currentSpace.current = spaceId;
    spaceReqSeqRef.current += 1;
    setOverview(null);
    setThreads([]);
    setBots([]);
    setRealRuns([]);
    setDelegations([]);
    setDraftDocContent("");
    setRepoLocalPath("");
    setNewProjectTitle("");
    setNewTodoTitle("");
    setNewBotName("");
    // Reset thread-scoped state so the previous Space's conversation never flashes or gets re-fetched.
    threadReqSeqRef.current += 1;
    setSelectedThreadId(null);
    setActiveThreadDetail(null);
    setThreadMessages([]);
    setThreadTasks([]);
    setUsage(undefined);
    setSelectedSpaceId(spaceId);
  }, [selectedSpaceId]);

  const hasActiveAsyncWork =
    (visibleActiveThread && threadTasks.some((t) => ["running", "queued", "worktree", "coding", "verifying", "preview"].includes(t.stage))) ||
    visibleRealRuns.some((r) => r.status === "running") ||
    visibleThreads.some((t) => t.turnStatus === "running") ||
    visibleDelegations.some((d) => d.status === "running");

  useEffect(() => {
    if (!selectedSpaceId || !hasActiveAsyncWork) return;
    const timer = setInterval(() => {
      // Never pass a preferred Space here: an in-flight poll must not pull the user back to an old Space.
      void Promise.all([
        refreshGlobal(),
        refreshSpace(selectedSpaceId),
        selectedThreadId ? refreshThread(selectedSpaceId, selectedThreadId) : Promise.resolve(),
      ]);
    }, 2500);
    return () => clearInterval(timer);
  }, [hasActiveAsyncWork, refreshGlobal, refreshSpace, refreshThread, selectedSpaceId, selectedThreadId]);

  const handleCreateSpace = useCallback(() => {
    const trimmed = newSpaceName.trim();
    if (!trimmed) {
      setFeedback((c) => c.spaceRequired);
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
        setFeedback(
          (c) => c.zh
            ? `已创建空间“${created.name}”（${c.label(created.defaultProfile)}）。`
            : `Created space "${created.name}" (${c.label(created.defaultProfile)}).`,
        );
        handleSelectSpace(created.id);
        return refreshGlobal();
      })
      .catch((error: unknown) => {
        setFeedback((lang) => lang.error(error));
      });
  }, [callCreateSpace, newSpaceName, newSpaceProfile, refreshGlobal, handleSelectSpace]);

  const handleCreateBot = useCallback(() => {
    if (!activeSpace) return;
    const trimmed = newBotName.trim();
    if (!trimmed) {
      setFeedback((c) => c.botRequired);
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
        setSetup(null);
        setFeedback(
          (c) => c.zh
            ? `已创建 Bot “${created.name}”（${created.provider}/${created.model}）。`
            : `Created Bot "${created.name}" (${created.provider}/${created.model}).`,
        );
        return refreshSpace(activeSpace.id);
      })
      .catch((error: unknown) => {
        setFeedback((lang) => lang.error(error));
      });
  }, [activeSpace, callCreateBot, newBotName, newBotTemplateId, refreshSpace]);

  const handleTogglePaused = useCallback(() => {
    if (!activeSpace) return;
    void callTogglePaused({ spaceId: activeSpace.id, paused: !activeSpace.paused })
      .then((updated) => {
        setFeedback((c) => `${c.space} “${updated.name}” · ${updated.paused ? c.paused : c.operational}`);
        return Promise.all([refreshGlobal(), refreshSpace(updated.id)]);
      })
      .catch((error: unknown) => {
        setFeedback((lang) => lang.error(error));
      });
  }, [activeSpace, callTogglePaused, refreshGlobal, refreshSpace]);

  const handleCreateProject = useCallback(() => {
    if (!activeSpace) return;
    const trimmed = newProjectTitle.trim();
    if (!trimmed) {
      setFeedback((c) => c.projectRequired);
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
        setFeedback(
          (c) => c.zh
            ? `已创建项目“${proj.title}”，进入规划与设计阶段。`
            : `Created project "${proj.title}" in Plan & Design.`,
        );
        return refreshSpace(activeSpace.id);
      })
      .catch((error: unknown) => {
        setFeedback((lang) => lang.error(error));
      });
  }, [activeSpace, callCreateProject, newProjectTitle, refreshSpace]);

  const handleSaveDraftDoc = useCallback(() => {
    if (!activeSpace || !visibleOverview?.projectId) {
      setFeedback((c) => c.createFirst);
      return;
    }
    const content = draftDocContent.trim();
    if (!content) {
      setFeedback((c) => c.draftRequired);
      return;
    }
    void callSaveDraftDoc({
      id: `doc-${draftDocKind}`,
      spaceId: activeSpace.id,
      projectId: visibleOverview.projectId,
      kind: draftDocKind,
      content,
    })
      .then((saved) => {
        setDraftDocContent("");
        setFeedback(
          (c) => c.zh
            ? `已保存草稿 ${saved.id} v${saved.version}。`
            : `Saved draft ${saved.id} v${saved.version}.`,
        );
        return refreshSpace(activeSpace.id);
      })
      .catch((error: unknown) => {
        setFeedback((lang) => lang.error(error));
      });
  }, [activeSpace, callSaveDraftDoc, draftDocContent, draftDocKind, refreshSpace, visibleOverview]);

  const handleCreateThread = useCallback(
    (botId: string, title: string, projectId: string | null) => {
      if (!activeSpace) return;
      void callCreateThread({
        spaceId: activeSpace.id,
        botId,
        projectId,
        title,
      })
        .then((created) => {
          if (activeSpace.id !== currentSpace.current) return;
          setSelectedThreadId(created.threadId);
          setFeedback(
            (c) => c.zh
              ? `已与 ${created.botName} 开始会话“${created.title}”。`
              : `Started thread "${created.title}" with ${created.botName}.`,
          );
          return Promise.all([
            refreshSpace(activeSpace.id),
            refreshThread(activeSpace.id, created.threadId),
          ]);
        })
        .catch((error: unknown) => {
          setFeedback((lang) => lang.error(error));
        });
    },
    [activeSpace, callCreateThread, refreshSpace, refreshThread],
  );

  const handleSendChatMessage = useCallback(
    async (threadId: string, body: string, contextId?: string) => {
      if (!activeSpace || activeSpace.paused) return false;
      try {
        await callSendChat({ spaceId: activeSpace.id, threadId, senderId: "studio-operator", body, contextId });
        setFeedback((c) => c.sent);
        await Promise.all([
          refreshSpace(activeSpace.id),
          currentThread.current === threadId ? refreshThread(activeSpace.id, threadId) : Promise.resolve(),
        ]);
        return true;
      } catch (error) {
        setFeedback((lang) => lang.error(error));
        return false;
      }
    },
    [activeSpace, callSendChat, refreshSpace, refreshThread],
  );

  const handleHandoffThread = useCallback(
    (projectId: string, botId: string, newTitle: string, summary: string) => {
      if (!activeSpace) return;
      void callHandoffThread({
        spaceId: activeSpace.id,
        projectId,
        botId,
        newTitle,
        readonlyContextSummary: summary,
      })
        .then((handed) => {
          setSelectedThreadId(handed.threadId);
          setFeedback(
            (c) => c.zh
              ? `项目上下文已交接到“${handed.title}”。`
              : `Handed off project context to "${handed.title}".`,
          );
          return Promise.all([
            refreshSpace(activeSpace.id),
            refreshThread(activeSpace.id, handed.threadId),
          ]);
        })
        .catch((error: unknown) => {
          setFeedback((lang) => lang.error(error));
        });
    },
    [activeSpace, callHandoffThread, refreshSpace, refreshThread],
  );

  async function handleDelegateTask(fromBotId: string, toBotId: string, title: string, instructions: string) {
    const origin = visibleActiveThread;
    if (!activeSpace || !origin || origin.botId !== fromBotId || activeSpace.paused) return false;
    try {
      await callDelegateTask({
        spaceId: activeSpace.id,
        fromBotId,
        toBotId,
        projectId: origin.projectId,
        parentThreadId: origin.threadId,
        title,
        instructions,
      });
      return true;
    } catch (error) {
      if (currentSpace.current === origin.spaceId && currentThread.current === origin.threadId)
        setFeedback((lang) => lang.error(error));
      return false;
    } finally {
      await Promise.all([
        refreshSpace(origin.spaceId),
        currentThread.current === origin.threadId
          ? refreshThread(origin.spaceId, origin.threadId)
          : undefined,
      ]);
    }
  }

  const handleReviewProposal = useCallback(
    async (proposalId: string, decision: "accept" | "reject", expectedContentHash: string) => {
      if (!activeSpace || !visibleOverview?.projectId) return false;
      return callReviewProposal({
        spaceId: activeSpace.id,
        projectId: visibleOverview.projectId,
        proposalId,
        decision, expectedContentHash,
      })
        .then((res) => {
          setFeedback((c) => {
            if (res.status !== "accepted") {
              return c.zh ? `已拒绝提案 ${proposalId}。` : `Rejected proposal ${proposalId}.`;
            }
            return c.zh
              ? `提案已采纳到草稿 ${res.createdDocId} v${res.createdDocVersion}。`
              : `Accepted proposal into draft ${res.createdDocId} v${res.createdDocVersion}.`;
          });
          return refreshSpace(activeSpace.id).then(() => true);
        })
        .catch((error: unknown) => {
          setFeedback((lang) => lang.error(error));
          return false;
        });
    },
    [activeSpace, callReviewProposal, refreshSpace, visibleOverview],
  );

  const handleFreezeRevision = useCallback(() => {
    if (!activeSpace || !visibleOverview?.projectId) return;
    const isInitial = !visibleOverview.executionBaselineRevisionId;
    const revisionId = `rev-${Date.now().toString(36)}`;
    void callFreezeRevision({
      revisionId,
      spaceId: activeSpace.id,
      projectId: visibleOverview.projectId,
      revisionKind: isInitial ? "initial" : "normative",
      milestoneTitle: copy.initialMilestone,
      issueTitle: copy.initialIssue,
      frozenBy: "studio-operator",
    })
      .then((res) => {
        setFeedback(
          (c) => c.zh
            ? `已冻结项目版本 ${res.revisionId} (#${res.revisionSeq})。`
            : `Frozen project revision ${res.revisionId} (#${res.revisionSeq}).`,
        );
        return Promise.all([refreshGlobal(), refreshSpace(activeSpace.id)]);
      })
      .catch((error: unknown) => {
        setFeedback((lang) => lang.error(error));
      });
  }, [activeSpace, copy, callFreezeRevision, refreshGlobal, refreshSpace, visibleOverview]);

  const handleGrantDelivery = useCallback(() => {
    if (!activeSpace || !visibleOverview?.projectId) return;
    void callGrantDelivery({
      spaceId: activeSpace.id,
      projectId: visibleOverview.projectId,
      principalId: "studio-operator",
      ttlMinutes: 10,
    })
      .then((grant) => {
        setFeedback(
          (c) => c.zh
            ? `已授权交付 ${grant.grantId}，有效期至 ${grant.expiresAt}。`
            : `Issued delivery grant ${grant.grantId} (expires ${grant.expiresAt}).`,
        );
      })
      .catch((error: unknown) => {
        setFeedback((lang) => lang.error(error));
      });
  }, [activeSpace, callGrantDelivery, visibleOverview]);

  const handleBindRepo = useCallback(() => {
    if (!activeSpace || !visibleOverview?.projectId) return;
    const trimmed = repoLocalPath.trim();
    if (!trimmed) {
      setFeedback((c) => c.pathRequired);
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
        setFeedback(
          (c) => c.zh
            ? `已绑定 Git 仓库“${bound.repoSlug}”（${bound.defaultBranch}）。`
            : `Bound Git repo "${bound.repoSlug}" (${bound.defaultBranch}).`,
        );
        return refreshSpace(activeSpace.id);
      })
      .catch((error: unknown) => {
        setFeedback((lang) => lang.error(error));
      });
  }, [activeSpace, callBindRepo, refreshSpace, repoDefaultBranch, repoLocalPath, visibleOverview]);

  async function handleDispatchReal(milestoneId: string, parentThreadId?: string) {
    if (!activeSpace || activeSpace.paused || !visibleOverview?.projectId) return false;
    const normalizedMode = agentModeId.trim();
    const normalizedThinking = agentThinkingId.trim();
    try {
      const run = await callDispatchReal({
        parentThreadId,
        spaceId: activeSpace.id,
        projectId: visibleOverview.projectId,
        milestoneId,
        authorityUserId: "studio-operator",
        provider: agentProvider.trim() || "codex/gpt-6-luna",
        ...(normalizedMode ? { modeId: normalizedMode } : {}),
        ...(normalizedThinking ? { thinkingOptionId: normalizedThinking } : {}),
      });
      if (!parentThreadId && activeSpace.id === currentSpace.current)
        setFeedback((c) => (c.zh ? `已派发至分支 ${run.branchName}。` : `Dispatched to ${run.branchName}.`));
      return true;
    } catch (error) {
      if (
        activeSpace.id === currentSpace.current &&
        (!parentThreadId || parentThreadId === currentThread.current)
      )
        setFeedback((lang) => lang.error(error));
      return false;
    } finally {
      await Promise.all([
        refreshGlobal(),
        refreshSpace(activeSpace.id),
        parentThreadId && currentThread.current === parentThreadId
          ? refreshThread(activeSpace.id, parentThreadId)
          : undefined,
      ]);
    }
  }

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
            (c) => {
              if (!res.delivered) return `${c.deliveryBlocked}: ${c.error(res.reason)}`;
              const sha = res.mergedCommitSha?.slice(0, 12) ?? "";
              const cleanup = res.worktreeCleaned ? c.cleaned : c.retained;
              return `${c.merged} ${sha} · ${cleanup}${res.cleanupWarning ? ` · ${c.warning}: ${c.error(res.cleanupWarning)}` : ""}`;
            },
          );
          return Promise.all([refreshGlobal(), refreshSpace(activeSpace.id),
            refreshThread(activeSpace.id, currentThread.current)]);
        })
        .catch((error: unknown) => {
          setFeedback((lang) => lang.error(error));
        });
    },
    [activeSpace, callShipMerge, refreshGlobal, refreshSpace, refreshThread],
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
            (c) => res.approved
              ? `${c.recorded}: ${c[verdict]} · ${briefId}`
              : `${c.decisionRejected}: ${c.error(res.reason)}`,
          );
          const nextId = activeSpace?.id ?? null;
          return Promise.all([refreshGlobal(), refreshSpace(nextId)]);
        })
        .catch((error: unknown) => {
          setFeedback((lang) => lang.error(error));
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
        setFeedback((c) => c.zh ? `已添加空间待办“${todo.title}”。` : `Added space todo "${todo.title}".`);
        return refreshSpace(activeSpace.id);
      })
      .catch((error: unknown) => {
        setFeedback((lang) => lang.error(error));
      });
  }, [activeSpace, callCreateTodo, newTodoTitle, refreshSpace]);

  const chatPanelColors = useMemo(
    () => ({
      surface0: theme.colors.surface0,
      surface1: theme.colors.surface1,
      surface2: theme.colors.surface2,
      border: theme.colors.border,
      foreground: theme.colors.foreground,
      foregroundMuted: theme.colors.foregroundMuted,
      accent: theme.colors.accent,
      accentForeground: theme.colors.accentForeground,
    }),
    [theme],
  );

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
        padding: layout.compact ? ui.md : ui.lg,
      },
      header: { marginBottom: ui.xs, flexDirection: "row" as const, alignItems: "center" as const,
        gap: ui.sm, minHeight: ui.target, flexWrap: "wrap" as const },
      switcher: { flexDirection: "row" as const, flexWrap: "wrap" as const,
        alignSelf: layout.compact ? ("stretch" as const) : ("flex-start" as const), padding: ui.xs, backgroundColor: theme.colors.surface2,
        borderRadius: ui.large, gap: ui.xs, marginBottom: ui.lg, maxWidth: "100%" as const },
      segment: { paddingHorizontal: ui.sm, paddingVertical: ui.xs, minHeight: ui.target,
        flexShrink: 1, flexDirection: "row" as const, alignItems: "center" as const, gap: ui.xs, justifyContent: "center" as const, borderRadius: ui.medium },
      title: {
        color: theme.colors.foreground,
        fontSize: 16,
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
    <ScrollView
      style={styles.root}
      contentContainerStyle={activeSurface === "bot_chat" && !layout.compact
        ? { flexGrow: 1, flexBasis: 0 } : undefined}
    >
      <View style={styles.header}>
        <Icon name="FolderOpen" size={18} color={theme.colors.foregroundMuted} />
        <Text accessibilityRole="header" numberOfLines={1} style={[styles.title, { flexShrink: 1 }]}>
          {visibleOverview?.projectTitle || activeSpace?.name || "Paseo Studio"}
        </Text>
        {activeSpace && !layout.compact ? (
          <Text style={styles.cardBody}>
            {activeSpace.paused ? copy.paused : visibleOverview?.latestRevisionId ?? copy.unfrozen}
          </Text>
        ) : null}
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: showDetails }}
          onPress={() => setShowDetails(!showDetails)}
          style={[styles.segment, { marginLeft: "auto", maxWidth: "56%" }]}>
          <Icon name="Layers" size={15} color={theme.colors.foregroundMuted} />
          <Text numberOfLines={1} style={[styles.tabLabel, { flexShrink: 1 }]}>{activeSpace?.name ?? (zh ? "空间与主机" : "Spaces & host")}</Text>
          <Icon name={showDetails ? "ChevronUp" : "ChevronDown"} size={14} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>
      {showDetails || !status ? <View style={{ marginBottom: ui.md }}>
        <Text selectable style={styles.subtitle}>
          {status
            ? `${copy.host} ${status.hostId} · ${copy.schema} v${status.schemaVersion} · ${copy.spaces} ${status.spaceCount} · ${copy.runs} ${status.activeRunCount} · ${copy.briefs} ${status.pendingBriefCount}`
            : copy.connecting}
        </Text>
      </View> : null}

      {feedback ? (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>{feedback(copy)}</Text>
        </View>
      ) : null}

      <View style={styles.switcher}>
        {SURFACES.map((surface) => {
          const isActive = surface === activeSurface;
          const badge =
            surface === "decision_inbox" && pendingBriefs.length > 0
              ? ` (${pendingBriefs.length})`
              : surface === "plan_design" && visibleOverview?.pendingDraftProposalCount
                ? "  " + visibleOverview.pendingDraftProposalCount : "";
          return (
            <Pressable
              accessibilityRole="tab"
              accessibilityState={{ selected: isActive }}
              key={surface}
              onPress={() => {
                if (surface === "plan_design" && !planSelectedThreadId && planThreads[0]) {
                  setSelectedThreadId(planThreads[0].threadId);
                }
                setActiveSurface(surface);
              }}
              style={[styles.segment, layout.compact ? { flexBasis: "31%", flexGrow: 1, paddingHorizontal: ui.xs } : null, isActive ? { backgroundColor: theme.colors.surface1 } : null]}
            >
              <Icon name={surfaceIcons[surface]} size={15} color={isActive ? theme.colors.foreground : theme.colors.foregroundMuted} />
              <Text style={[styles.tabLabel, { flexShrink: 1, textAlign: "center" }, isActive ? { fontWeight: "600" } : { color: theme.colors.foregroundMuted }]}>
                {copy[surface]}
                {badge}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {showDetails && spaces.length > 0 ? (
        <View style={styles.tabRow}>
          {spaces.map((space) => {
            const selected = space.id === selectedSpaceId;
            return (
              <Pressable
                key={space.id}
                onPress={() => handleSelectSpace(space.id)}
                style={[styles.tab, selected ? styles.tabActive : null]}
              >
                <Text style={styles.tabLabel}>
                  {space.name} ({label(space.paused ? "paused" : space.defaultProfile)})
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {activeSurface === "control_tower" ? (
        <View>
          {activeSpace ? (
            <View style={styles.card}>
              <View style={[styles.btnRow, { alignItems: "center", justifyContent: "space-between" }]}>
                <Text accessibilityRole="header" style={[styles.cardTitle, { flexShrink: 1 }]}>
                  {visibleOverview?.projectTitle || activeSpace.name}
                </Text>
                <Pressable accessibilityRole="button" style={styles.segment}
                  onPress={() => setSetup(setup === "space" ? null : "space")}>
                  <Text style={styles.tabLabel}>{setup === "space" ? (zh ? "收起" : "Close") : copy.createSpace}</Text>
                </Pressable>
              </View>
              <Text style={styles.cardBody}>
                {activeSpace.paused ? copy.pausedReadOnly : visibleOverview?.latestRevisionId ?? copy.unfrozen}
              </Text>
              <View style={styles.btnRow}>
                <Pressable onPress={() => {
                  if (!planSelectedThreadId && planThreads[0]) setSelectedThreadId(planThreads[0].threadId);
                  setActiveSurface("plan_design");
                }} style={setup ? styles.tab : styles.primaryBtn}>
                  <Text style={setup ? styles.tabLabel : styles.primaryBtnText}>{visibleOverview?.projectId ? copy.room : copy.newProject}</Text>
                </Pressable>
                <Text style={[styles.cardBody, { alignSelf: "center" }]}>
                  {copy.proposals} {visibleOverview?.pendingDraftProposalCount ?? 0}　·　{copy.documents} {visibleOverview?.documents.length ?? 0}
                </Text>
              </View>
            </View>
          ) : null}
          {!activeSpace || setup === "space" ? <View style={styles.card}>
            <Text style={styles.cardTitle}>{copy.createSpaceTitle}</Text>
            <TextInput
              value={newSpaceName}
              onChangeText={setNewSpaceName}
              placeholder={copy.spaceName}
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
                  <Text style={styles.tabLabel}>{label(profile)}</Text>
                </Pressable>
              ))}
            </View>
            <View style={styles.btnRow}>
              <Pressable onPress={handleCreateSpace} style={styles.primaryBtn}>
                <Text style={styles.primaryBtnText}>{copy.createSpace}</Text>
              </Pressable>
            </View>
          </View> : null}

          {activeSpace ? (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>
                {copy.space}: {activeSpace.name} · Bot ({visibleBots.length})
              </Text>
              {showDetails ? <Text style={styles.cardBody}>
                {copy.authority}: {activeSpace.authorityHostId} · {copy.isolation}: {label(activeSpace.isolationMode)}
              </Text> : null}
              {visibleBots.map((bot) => (
                <Text key={bot.id} style={styles.cardBody}>
                  {bot.name}　·　{label(bot.kind)}　·　{bot.provider}/{bot.model} ({label(bot.thinkingOptionId)})
                </Text>
              ))}
              {!activeSpace.paused ? <View>
              <Pressable accessibilityRole="button" style={[styles.segment, { alignSelf: "flex-start" }]}
                onPress={() => setSetup(setup === "bot" ? null : "bot")}>
                <Text style={styles.tabLabel}>{setup === "bot" ? (zh ? "收起" : "Close") : copy.createBot}</Text>
              </Pressable>
              {setup === "bot" ? <View>
              <TextInput
                value={newBotName}
                onChangeText={setNewBotName}
                placeholder={copy.botName}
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
                    <Text style={styles.tabLabel}>{label(tpl.id, tpl.title)}</Text>
                  </Pressable>
                ))}
              </View>
              <View style={styles.btnRow}>
                <Pressable onPress={handleCreateBot} style={styles.primaryBtn}>
                  <Text style={styles.primaryBtnText}>{copy.createBot}</Text>
                </Pressable>
              </View>
              </View> : null}
              </View> : null}
            </View>
          ) : null}
        </View>
      ) : null}

      {activeSurface === "bot_chat" && activeSpace ? (
        <View
          onLayout={({nativeEvent:{layout:{width,height}}}) => setChatBounds({width,height})}
          style={layout.compact ? undefined : { flex: 1, minHeight: ui.minChatHeight }}
        >
          <PaneSize.Provider value={paneSize(chatBounds.width,chatBounds.height)}>
          <BotChatPanel
            key={JSON.stringify([activeSpace.id, selectedThreadId])}
            tasks={visibleActiveThread ? threadTasks : []}
            usage={visibleActiveThread ? usage : undefined}
            provider={agentProvider.trim() || "codex/gpt-6-luna"}
            milestones={visibleOverview?.executionBaselineRevisionId && visibleActiveThread?.projectId === visibleOverview.projectId
              ? visibleOverview.milestones.filter((m) => m.status === "planned") : []}
            onRun={handleDispatchReal}
            compact={layout.compact || (chatBounds.width > 0 && chatBounds.width < ui.split)}
            paused={activeSpace.paused}
            title={`${copy.bot_chat} · ${activeSpace.name}`}
            bots={visibleBots}
            threads={visibleThreads}
            selectedThreadId={selectedThreadId}
            messages={visibleThreadMessages}
            activeThread={visibleActiveThread}
            onSelectThread={(threadId) => setSelectedThreadId(threadId)}
            onCreateThread={(botId, title) => handleCreateThread(botId, title, null)}
            onSendMessage={handleSendChatMessage}
            onHandoffThread={handleHandoffThread}
            onDelegateTask={handleDelegateTask}
            colors={chatPanelColors}
            fontSize={theme.fontSize}
          />
          </PaneSize.Provider>
        </View>
      ) : null}

      {activeSurface === "plan_design" ? (
        <View>
          {!activeSpace ? <Text style={styles.cardBody}>{copy.createSpaceTitle}</Text> : !visibleOverview ?
            <Pressable onPress={() => void refreshSpace(activeSpace.id)} style={styles.segment}>
              <Text style={styles.tabLabel}>{zh ? "正在读取项目，点此重试" : "Loading project. Tap to retry."}</Text>
            </Pressable> : <PlanDesignPanel
            key={JSON.stringify([activeSpace?.id, planProjectId])}
            spaceId={activeSpace?.id ?? ""}
            projectId={planProjectId ?? ""}
            paused={activeSpace?.paused ?? true}
            bots={visibleBots}
            threads={planThreads}
            selectedThreadId={planSelectedThreadId}
            onSelectThread={setSelectedThreadId}
            executionBaselineRevisionId={visibleOverview?.executionBaselineRevisionId ?? null}
            documents={visibleOverview?.documents ?? []}
            draftProposals={visibleOverview?.draftProposals ?? []}
            onReviewProposal={handleReviewProposal}
            chat={
              activeSpace && planProjectId ? (
                <BotChatPanel
                  embedded
                  compact={layout.compact}
                  repos={visibleOverview?.repoBindings}
                  paused={activeSpace.paused}
                  title={copy.discussion}
                  bots={visibleBots}
                  threads={planThreads}
                  selectedThreadId={planSelectedThreadId}
                  messages={planThreadMessages}
                  activeThread={planActiveThread}
                  onSelectThread={(threadId) => setSelectedThreadId(threadId)}
                  onCreateThread={(botId, title) =>
                    handleCreateThread(botId, title, planProjectId)
                  }
                  onSendMessage={handleSendChatMessage}
                  onHandoffThread={handleHandoffThread}
                  onDelegateTask={handleDelegateTask}
                  colors={chatPanelColors}
                  fontSize={theme.fontSize}
                />
              ) : undefined
            }
            compact={layout.compact}
            colors={chatPanelColors}
            controls={activeSpace && !activeSpace.paused ? (
            <View style={{ padding: ui.lg }}>
              {!visibleOverview?.projectId ? (
                <View>
                  <Text style={styles.cardTitle}>{copy.newProject}</Text>
                  <TextInput
                    value={newProjectTitle}
                    onChangeText={setNewProjectTitle}
                    placeholder={copy.projectTitle}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={styles.input}
                  />
                  <View style={styles.btnRow}>
                    <Pressable onPress={handleCreateProject} style={styles.primaryBtn}>
                      <Text style={styles.primaryBtnText}>{copy.createProject}</Text>
                    </Pressable>
                  </View>
                </View>
              ) : (
                <View>
                  <View style={styles.tabRow}>
                    {DOC_KINDS.map((kind) => (
                      <Pressable
                        key={kind}
                        onPress={() => setDraftDocKind(kind)}
                        style={[styles.tab, draftDocKind === kind ? styles.tabActive : null]}
                      >
                        <Text style={styles.tabLabel}>{label(kind)}</Text>
                      </Pressable>
                    ))}
                  </View>
                  <TextInput
                    value={draftDocContent}
                    onChangeText={setDraftDocContent}
                    placeholder={zh ? `填写${label(draftDocKind)}草稿…` : `Draft ${label(draftDocKind)} notes...`}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    multiline
                    style={styles.input}
                  />
                  <View style={styles.btnRow}>
                    <Pressable onPress={handleSaveDraftDoc} style={styles.primaryBtn}>
                      <Text style={styles.primaryBtnText}>{copy.saveDraft} ({label(draftDocKind)})</Text>
                    </Pressable>
                    <Pressable onPress={handleFreezeRevision} style={styles.tab}>
                      <Text style={styles.tabLabel}>{copy.freeze}</Text>
                    </Pressable>
                  </View>
                  <Text style={[styles.cardTitle, { marginTop: 12 }]}>
                    {copy.repositories} ({visibleOverview.repoBindings.length})
                  </Text>
                  {visibleOverview.repoBindings.map((repo) => (
                    <Text key={repo.id} style={styles.cardBody}>
                      • {repo.repoSlug} ({repo.defaultBranch}, {label(repo.deliveryAdapter)})
                    </Text>
                  ))}
                  <TextInput
                    value={repoLocalPath}
                    onChangeText={setRepoLocalPath}
                    placeholder={copy.repoPath}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={styles.input}
                  />
                  <TextInput
                    value={repoDefaultBranch}
                    onChangeText={setRepoDefaultBranch}
                    placeholder={copy.defaultBranch}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={styles.input}
                  />
                  <View style={styles.btnRow}>
                    <Pressable onPress={handleBindRepo} style={styles.tab}>
                      <Text style={styles.tabLabel}>{copy.bindRepo}</Text>
                    </Pressable>
                  </View>
                </View>
              )}
            </View>
          ) : null}
          />}
        </View>
      ) : null}

      {activeSurface === "execution" ? (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>
            {copy.execution}
            {activeSpace ? ` · ${activeSpace.name}` : ""}
          </Text>
          <Text style={styles.cardBody}>
            {visibleOverview?.milestones.length
              ? `${copy.activeProject}: ${visibleOverview.projectTitle} (${copy.baseline} ${visibleOverview.executionBaselineRevisionId ?? copy.unfrozen})`
              : copy.noMilestones}
          </Text>
          <TextInput
            value={agentProvider}
            onChangeText={setAgentProvider}
            placeholder={copy.agentProvider}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={styles.input}
          />
          <TextInput
            value={agentModeId}
            onChangeText={setAgentModeId}
            placeholder={copy.agentMode}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={styles.input}
          />
          <TextInput
            value={agentThinkingId}
            onChangeText={setAgentThinkingId}
            placeholder={copy.reasoning}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={styles.input}
          />
          {(visibleOverview?.milestones ?? []).map((ms) => (
            <View key={ms.id} style={styles.card}>
              <Text style={styles.cardTitle}>
                M{ms.seq}: {ms.title} [{label(ms.status)}]
              </Text>
              <Text style={styles.cardBody}>
                {copy.manifest}: {ms.previewManifestHash ? ms.previewManifestHash.slice(0, 12) : copy.notBuilt}
              </Text>
              <View style={styles.btnRow}>
                <Pressable
                  onPress={() => void handleDispatchReal(ms.id)}
                  style={styles.primaryBtn}
                >
                  <Text style={styles.primaryBtnText}>
                    {copy.dispatch}
                  </Text>
                </Pressable>
              </View>
            </View>
          ))}
          {visibleDelegations.length > 0 ? (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>
                {copy.delegations} ({visibleDelegations.length})
              </Text>
              {visibleDelegations.slice(0, 5).map((del) => (
                <Text key={del.id} style={styles.cardBody}>
                  • [{label(del.status)}] {del.title} ({del.fromBotId} → {del.toBotId})
                  {del.receiptSummary ? `: ${del.receiptSummary.slice(0, 120)}` : ""}
                </Text>
              ))}
            </View>
          ) : null}
          {visibleRealRuns.map((run) => (
            <View key={run.runId} style={styles.card}>
              <Text style={styles.cardTitle}>
                {copy.run} {run.runId} [{label(run.stage)}] · {run.provider}
              </Text>
              <Text style={styles.cardBody}>
                {copy.branch}: {run.branchName} · {copy.commit}: {run.candidateSha ? run.candidateSha.slice(0, 12) : copy.pending}
              </Text>
              <Text style={styles.cardBody}>
                {copy.preview}: {run.previewUrl ?? copy.none} · {copy.changed}: {run.changedFiles.length}
              </Text>
              {run.error ? <Text style={styles.cardBody}>{copy.errorTitle}: {copy.error(run.error)}</Text> : null}
              {run.stage === "awaiting_decision" ? (
                <View style={styles.btnRow}>
                  <Pressable onPress={handleGrantDelivery} style={styles.tab}>
                    <Text style={styles.tabLabel}>{copy.grant}</Text>
                  </Pressable>
                  <Pressable onPress={() => handleShipMerge(run.runId)} style={styles.primaryBtn}>
                    <Text style={styles.primaryBtnText}>
                      {copy.merge}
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
            <Text style={styles.cardTitle}>{copy.spaceControls}</Text>
            <View style={styles.btnRow}>
              <Pressable onPress={handleTogglePaused} style={styles.tab}>
                <Text style={styles.tabLabel}>
                  {activeSpace.paused ? copy.resume : copy.pause}
                </Text>
              </Pressable>
            </View>
            <TextInput
              value={newTodoTitle}
              onChangeText={setNewTodoTitle}
              placeholder={copy.todoPlaceholder}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[styles.input, { marginTop: 10 }]}
            />
            <View style={styles.btnRow}>
              <Pressable onPress={handleCreateTodo} style={styles.primaryBtn}>
                <Text style={styles.primaryBtnText}>{copy.addTodo}</Text>
              </Pressable>
            </View>
            {(visibleOverview?.todos ?? []).map((todo) => (
              <Text key={todo.id} style={styles.cardBody}>
                • [{label(todo.status)}] {todo.title}
              </Text>
            ))}
          </View>
        </View>
      ) : null}
    </ScrollView>
  );
}
