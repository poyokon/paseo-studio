import { usePaneSize } from "./ui/pane-size";
import { conversationItems, TaskCard, TaskInspector } from "./task-inspector";
import { WorkerList, UsageRow, WorkerConversation } from "./worker-conversation";
import { ChatComposer, type Repo, type Send } from "./chat-composer";
import { Icon } from "@getpaseo/plugin/client/ui";
import { ThreadList } from "./thread-list";
import { Workspace } from "./ui/shell";
import { Action, PaneHeading } from "./ui/primitives";
import { ui } from "./ui/tokens";
import { useStudioCopy, type StudioCopy } from "./language";
import { useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type {
  BotMessageViewDto,
  BotSummary,
  BotThreadSummaryDto,
  SessionUsage,
  ThreadTask,
} from "../shared/studio";

export interface BotChatPanelProps {
  title: string;
  bots: readonly BotSummary[];
  threads: readonly BotThreadSummaryDto[];
  selectedThreadId: string | null;
  messages: readonly BotMessageViewDto[];
  tasks?: readonly ThreadTask[];
  usage?: SessionUsage;
  milestones?: readonly { id: string; title: string }[];
  provider?: string;
  onRun?: (milestoneId: string, threadId: string) => Promise<boolean>;
  activeThread: BotThreadSummaryDto | null;
  onSelectThread: (threadId: string) => void;
  onCreateThread: (botId: string, title: string) => void;
  onSendMessage: Send;
  repos?: readonly Repo[];
  embedded?: boolean;
  compact?: boolean;
  paused?: boolean;
  onHandoffThread?: (projectId: string, botId: string, newTitle: string, summary: string) => void;
  onDelegateTask?: (
    fromBotId: string,
    toBotId: string,
    title: string,
    instructions: string,
  ) => Promise<boolean>;
  colors: {
    surface0: string;
    surface1: string;
    surface2: string;
    border: string;
    foreground: string;
    foregroundMuted: string;
    accent: string;
    accentForeground: string;
  };
  fontSize?: { sm?: number; base?: number };
}

function formatCardSummary(copy: StudioCopy, cardJson: string | null): string | null {
  if (!cardJson) return null;
  try {
    const parsed = JSON.parse(cardJson) as {
      kind?: string;
      card?: { title?: string; status?: string; summary?: string; options?: Array<{ label?: string }> };
    };
    if (parsed.kind === "reply" && parsed.card) {
      return `[${copy.card}: ${parsed.card.title ?? copy.summary}${parsed.card.status ? ` · ${parsed.card.status}` : ""}] ${parsed.card.summary ?? ""}`.trim();
    }
    if (parsed.kind === "choices" && parsed.card?.options) {
      const labels = parsed.card.options
        .map((o) => o.label)
        .filter(Boolean)
        .join(" / ");
      return `[${copy.choices}: ${labels}]`;
    }
  } catch {
    return null;
  }
  return null;
}

export function BotChatPanel({
  title,
  bots,
  threads,
  selectedThreadId,
  messages,
  tasks = [],
  usage,
  milestones = [],
  provider,
  onRun,
  activeThread,
  onSelectThread,
  onCreateThread,
  onSendMessage,
  embedded,
  repos,
  paused,
  compact,
  onHandoffThread,
  onDelegateTask,
  colors,
  fontSize,
}: BotChatPanelProps) {
  const copy = useStudioCopy();
  const size = usePaneSize();
  const [workerId, setWorkerId] = useState<string>();
  const [open, setOpen] = useState<boolean>();
  const [selected, setSelected] = useState<string>();
  const [pending, setPending] = useState(false);
  const lock = useRef(false);
  const [confirmRun, setConfirmRun] = useState<string>();
  const scoped = tasks.filter((t) => t.threadId === activeThread?.threadId);
  const worker = scoped.find((t) => t.id === workerId);
  const chosen = worker ?? scoped.find((t) => t.id === selected) ?? scoped.at(-1);
  const items = conversationItems(messages, scoped);
  const lastKey = items.at(-1);
  const lastId = lastKey && ("task" in lastKey ? lastKey.task.id : lastKey.message.id);
  const lastShown = useRef<string | undefined>(undefined);
  function focusTask(id: string) {
    setSelected(id);
    if (worker) setWorkerId(id);
    setOpen(true);
  }
  async function submit(action: () => Promise<boolean>) {
    if (lock.current) return;
    lock.current = true;
    setPending(true);
    try {
      if (await action()) {
        setManage(false);
        setConfirmRun(undefined);
        setSelected(undefined);
        setOpen(undefined);
        setDelegatePrompt("");
      }
    } finally {
      lock.current = false;
      setPending(false);
    }
  }
  const [selectedBotId, setSelectedBotId] = useState<string>(bots[0]?.id ?? "");
  const [newThreadTitle, setNewThreadTitle] = useState("");
  const [manage, setManage] = useState(false);
  const transcript = useRef<ScrollView>(null);
  const [delegateTargetBotId, setDelegateTargetBotId] = useState<string>("");
  const [delegatePrompt, setDelegatePrompt] = useState("");

  const resolvedBotId = bots.some((b) => b.id === selectedBotId) ? selectedBotId : (bots[0]?.id ?? "");
  const otherBots = bots.filter((b) => b.id !== (activeThread?.botId ?? resolvedBotId));
  const resolvedDelegateTarget = otherBots.some((b) => b.id === delegateTargetBotId)
    ? delegateTargetBotId
    : (otherBots[0]?.id ?? "");

  const showManagement = !paused && (manage || threads.length === 0);

  const styles = useMemo(
    () => ({
      meta: {
        color: colors.foregroundMuted,
        fontSize: Math.max(fontSize?.sm ?? 0, size.caption),
        marginBottom: 6,
      },
      row: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
        marginBottom: 8,
      },
      pill: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        minHeight: ui.target,
        justifyContent: "center" as const,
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
        fontSize: Math.max(fontSize?.sm ?? 0, size.caption),
      },
      input: {
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        color: colors.foreground,
        backgroundColor: colors.surface0,
        fontSize: Math.max(fontSize?.base ?? 0, size.body),
        marginBottom: 8,
      },
      msgBox: {
        paddingVertical: compact ? ui.xs : ui.md,
        paddingHorizontal: ui.sm,
        maxWidth: ui.reading,
      },
      msgUser: {
        alignSelf: "flex-end" as const,
        paddingHorizontal: ui.lg,
        borderRadius: ui.large,
        backgroundColor: colors.surface2,
      },
      msgSystem: {
        alignSelf: "center" as const,
        alignItems: "center" as const,
        paddingVertical: ui.xs,
      },
      msgHeader: {
        color: colors.foregroundMuted,
        fontSize: 12,
      },
      msgBody: {
        lineHeight: size.line,
        color: colors.foreground,
        fontSize: Math.max(fontSize?.base ?? 0, size.body),
      },
    }),
    [colors, fontSize, compact, size],
  );

  const fill = !compact && !embedded;
  const grow = fill && !showManagement ? { flex: 1, minHeight: 0 } : { flexGrow: 1 };
  const conversation = (
    <>
      <PaneHeading
        colors={colors}
        icon="MessageSquare"
        title={activeThread?.title ?? title}
        detail={
          paused
            ? copy.paused
            : activeThread && activeThread.turnStatus !== "idle" && !compact
              ? copy.label(activeThread.turnStatus)
              : undefined
        }
      >
        {!embedded && activeThread ? (
          <Action
            dense
            colors={colors}
            icon="PanelRight"
            label={(copy.zh ? "任务 " : "Tasks ") + scoped.length}
            onPress={() => {
              setSelected(undefined);
              setOpen(true);
            }}
          />
        ) : null}
        {threads.length > 0 && !paused && bots.length ? (
          <Action
            colors={colors}
            icon={manage ? "ChevronUp" : "SlidersHorizontal"}
            selected={manage}
            dense={!compact}
            onPress={() => {
              setConfirmRun(undefined);
              setManage(!manage);
            }}
            label={manage ? (copy.zh ? "收起" : "Close") : copy.zh ? "管理" : "Manage"}
          />
        ) : null}
      </PaneHeading>
      <View style={{ padding: ui.md, ...grow }}>
        {paused ? <Text style={styles.meta}>{copy.pausedReadOnly}</Text> : null}
        {bots.length === 0 ? (
          <Text style={styles.meta}>{copy.noBots}</Text>
        ) : (
          <View style={grow}>
            {showManagement ? (
              <View>
                <View style={styles.row}>
                  {bots.map((bot) => (
                    <Pressable
                      key={bot.id}
                      onPress={() => setSelectedBotId(bot.id)}
                      style={[styles.pill, resolvedBotId === bot.id ? styles.pillActive : null]}
                    >
                      <Text style={styles.pillText}>
                        {bot.name} ({bot.provider}/{bot.model})
                      </Text>
                    </Pressable>
                  ))}
                </View>
                <TextInput
                  value={newThreadTitle}
                  onChangeText={setNewThreadTitle}
                  placeholder={copy.threadTitle}
                  placeholderTextColor={colors.foregroundMuted}
                  style={styles.input}
                />
                <View style={styles.row}>
                  <Pressable
                    onPress={() => {
                      if (!resolvedBotId) return;
                      const cleanTitle = newThreadTitle.trim() || copy.newThread;
                      onCreateThread(resolvedBotId, cleanTitle);
                      setNewThreadTitle("");
                      setManage(false);
                    }}
                    style={styles.pill}
                  >
                    <Text style={styles.pillText}>{copy.start}</Text>
                  </Pressable>
                  {activeThread?.projectId && activeThread.status === "active" && onHandoffThread ? (
                    <Pressable
                      onPress={() =>
                        onHandoffThread(
                          activeThread.projectId!,
                          activeThread.botId,
                          `${activeThread.title} (${copy.continued})`,
                          copy.zh
                            ? `接续会话 ${activeThread.threadId}，此前共 ${messages.length} 条消息。`
                            : `Continued from ${activeThread.threadId} with ${messages.length} prior message(s).`,
                        )
                      }
                      style={styles.pill}
                    >
                      <Text style={styles.pillText}>{copy.handoff}</Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            ) : null}
            {activeThread ? (
              <View style={grow}>
                {activeThread.lastError ? (
                  <Text accessibilityRole="alert" style={styles.meta}>
                    {copy.error(activeThread.lastError)}
                  </Text>
                ) : null}
                {showManagement && activeThread.status === "active" && onRun && milestones.length > 0 ? (
                  <View style={{ gap: ui.sm }}>
                    <Text style={styles.meta}>
                      {copy.zh ? "执行里程碑" : "Run milestone"} · {provider}
                    </Text>
                    {milestones.map((m) =>
                      confirmRun === m.id ? (
                        <View key={m.id} style={styles.row}>
                          <Text style={styles.pillText}>{m.title}</Text>
                          <Action
                            colors={colors}
                            disabled={pending}
                            label={copy.zh ? "取消" : "Cancel"}
                            onPress={() => setConfirmRun(undefined)}
                          />
                          <Action
                            colors={colors}
                            disabled={pending}
                            label={copy.zh ? "确认派发" : "Confirm dispatch"}
                            icon="Play"
                            onPress={() => void submit(() => onRun(m.id, activeThread.threadId))}
                          />
                        </View>
                      ) : (
                        <Action
                          key={m.id}
                          disabled={pending}
                          colors={colors}
                          icon="Play"
                          label={m.title}
                          onPress={() => setConfirmRun(m.id)}
                        />
                      ),
                    )}
                  </View>
                ) : null}
                <ScrollView
                  nestedScrollEnabled
                  ref={transcript}
                  style={{
                    ...(fill && !showManagement
                      ? grow
                      : { maxHeight: compact ? ui.compactTranscript : ui.embeddedTranscript, flexGrow: 1 }),
                    marginBottom: ui.sm,
                  }}
                  contentContainerStyle={{
                    paddingVertical: compact ? ui.xs : ui.md,
                    gap: compact ? ui.xs : ui.sm,
                    minHeight: compact ? 190 : 320,
                  }}
                  onContentSizeChange={() => {
                    if (lastId !== lastShown.current) {
                      lastShown.current = lastId;
                      transcript.current?.scrollToEnd({ animated: false });
                    }
                  }}
                >
                  {items.length === 0 ? (
                    <Text style={styles.meta}>
                      {copy.zh
                        ? `发送消息，开始与 ${activeThread.botName} 共创。`
                        : `Send a message to start working with ${activeThread.botName}.`}
                    </Text>
                  ) : (
                    items.map((item) => {
                      if ("task" in item)
                        return (
                          <TaskCard
                            key={"task:" + item.task.id}
                            task={item.task}
                            selected={chosen === item.task}
                            colors={colors}
                            onSelect={() => focusTask(item.task.id)}
                          />
                        );
                      const msg = item.message;
                      const cardNote = formatCardSummary(copy, msg.cardJson);
                      const system = msg.senderKind === "system";
                      const human = msg.senderKind === "human";
                      return (
                        <View
                          key={msg.id}
                          style={[styles.msgBox, human ? styles.msgUser : system ? styles.msgSystem : null]}
                        >
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              gap: ui.xs,
                              marginBottom: ui.xs,
                            }}
                          >
                            <Icon
                              name={human ? "User" : system ? "Info" : "Bot"}
                              size={14}
                              color={colors.foregroundMuted}
                            />
                            <Text style={styles.msgHeader}>
                              {msg.senderKind === "bot" ? activeThread.botName : copy.label(msg.senderKind)}
                            </Text>
                          </View>
                          <Text
                            selectable
                            style={[
                              styles.msgBody,
                              system
                                ? { color: colors.foregroundMuted, fontSize: 12, textAlign: "center" }
                                : null,
                            ]}
                          >
                            {msg.body}
                          </Text>
                          {cardNote ? <Text style={styles.meta}>{cardNote}</Text> : null}
                        </View>
                      );
                    })
                  )}
                </ScrollView>
                {!paused && activeThread.status === "active" ? (
                  <ChatComposer
                    key={activeThread.threadId}
                    thread={activeThread}
                    repos={repos}
                    colors={colors}
                    onSend={onSendMessage}
                  />
                ) : activeThread.status !== "active" ? (
                  <Text style={styles.meta}>
                    {copy.label(activeThread.status)} · {copy.readOnly}
                  </Text>
                ) : null}

                {showManagement &&
                activeThread.status === "active" &&
                onDelegateTask &&
                otherBots.length > 0 ? (
                  <View style={{ marginTop: 8 }}>
                    <Text style={styles.meta}>{copy.delegateTitle}</Text>
                    <View style={styles.row}>
                      {otherBots.map((bot) => (
                        <Pressable
                          key={bot.id}
                          onPress={() => setDelegateTargetBotId(bot.id)}
                          style={[styles.pill, resolvedDelegateTarget === bot.id ? styles.pillActive : null]}
                        >
                          <Text style={styles.pillText}>
                            {copy.delegate} → {bot.name}
                          </Text>
                        </Pressable>
                      ))}
                    </View>
                    <TextInput
                      value={delegatePrompt}
                      onChangeText={setDelegatePrompt}
                      placeholder={copy.instructions}
                      placeholderTextColor={colors.foregroundMuted}
                      style={styles.input}
                    />
                    <View style={styles.row}>
                      <Pressable
                        disabled={pending}
                        onPress={() => {
                          const text = delegatePrompt.trim();
                          if (!text || !resolvedDelegateTarget) return;
                          void submit(() =>
                            onDelegateTask(
                              activeThread.botId,
                              resolvedDelegateTarget,
                              text.split("\n")[0]!.slice(0, 60),
                              text,
                            ),
                          );
                        }}
                        style={styles.pill}
                      >
                        <Text style={styles.pillText}>{copy.assign}</Text>
                      </Pressable>
                    </View>
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>
        )}
      </View>
    </>
  );
  if (embedded) return conversation;
  const nav = (stacked: boolean) => (
    <ThreadList
      bots={bots}
      colors={colors}
      compact={stacked}
      threads={threads}
      selectedId={worker ? null : selectedThreadId}
      onSelect={(id) => {
        setWorkerId(undefined);
        onSelectThread(id);
      }}
      paused={paused}
      summary={activeThread ? <UsageRow colors={colors} usage={usage} /> : null}
    >
      {activeThread
        ? (close) => (
            <WorkerList
              tasks={scoped}
              selectedId={worker?.id}
              colors={colors}
              onSelect={(id) => {
                setWorkerId(id);
                setSelected(id);
                setOpen(undefined);
                close();
              }}
            />
          )
        : undefined}
    </ThreadList>
  );
  return (
    <Workspace
      fill={fill}
      colors={colors}
      compact={!!compact}
      navigation={nav}
      inspectorOpen={open}
      inspector={
        activeThread ? (
          <TaskInspector
            colors={colors}
            fill={fill}
            tasks={scoped}
            selected={chosen}
            onSelect={focusTask}
            onClose={() => setOpen(compact ? undefined : false)}
          />
        ) : null
      }
    >
      <ScrollView
        nestedScrollEnabled
        scrollEnabled={showManagement}
        style={{ display: worker ? "none" : "flex", ...(fill ? { flex: 1, minHeight: 0 } : { flexGrow: 1 }) }}
        contentContainerStyle={grow}
      >
        {conversation}
      </ScrollView>
      {worker && activeThread ? (
        <WorkerConversation
          key={worker.id}
          fill={fill}
          task={worker}
          spaceId={activeThread.spaceId}
          colors={colors}
          onBack={() => setWorkerId(undefined)}
          onDetail={() => setOpen(true)}
        />
      ) : null}
    </Workspace>
  );
}
