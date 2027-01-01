import { ChatComposer, type Repo, type Send } from "./chat-composer";
import { Action } from "./ui/primitives";
import { ui } from "./ui/tokens";
import { useStudioCopy, type StudioCopy } from "./language";
import { useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type { BotMessageViewDto, BotSummary, BotThreadSummaryDto } from "../shared/studio";

export interface BotChatPanelProps {
  title: string;
  bots: readonly BotSummary[];
  threads: readonly BotThreadSummaryDto[];
  selectedThreadId: string | null;
  messages: readonly BotMessageViewDto[];
  activeThread: BotThreadSummaryDto | null;
  onSelectThread: (threadId: string) => void;
  onCreateThread: (botId: string, title: string) => void;
  onSendMessage: Send;
  repos?: readonly Repo[];
  embedded?: boolean;
  compact?: boolean;
  paused?: boolean;
  onHandoffThread?: (projectId: string, botId: string, newTitle: string, summary: string) => void;
  onDelegateTask?: (fromBotId: string, toBotId: string, title: string, instructions: string) => void;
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
      card: {
        padding: 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        marginBottom: 10,
      },
      heading: {
        color: colors.foreground,
        fontSize: fontSize?.base ?? 15,
        fontWeight: "600" as const,
        marginBottom: 6,
      },
      meta: {
        color: colors.foregroundMuted,
        fontSize: fontSize?.sm ?? 12,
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
        fontSize: fontSize?.sm ?? 12,
      },
      input: {
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        color: colors.foreground,
        backgroundColor: colors.surface0,
        fontSize: fontSize?.sm ?? 13,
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
      msgHeader: {
        color: colors.foregroundMuted,
        fontSize: 12,
        marginBottom: 4,
      },
      msgBody: {
        lineHeight: 23,
        color: colors.foreground,
        fontSize: fontSize?.sm ?? 13,
      },
    }),
    [colors, fontSize, compact],
  );

  return (
    <View style={embedded ? { padding: compact ? ui.md : ui.lg, flexGrow: 1 } : styles.card}>
      {!embedded ? <Text style={styles.heading}>{title}</Text> : null}
      {paused ? <Text style={styles.meta}>{copy.pausedReadOnly}</Text> : null}
      {bots.length === 0 ? (
        <Text style={styles.meta}>{copy.noBots}</Text>
      ) : (
        <View style={{ flexGrow: 1 }}>
          {threads.length && !paused ? (
            <View
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "center",
                gap: ui.sm,
              }}
            >
              <Text style={[styles.meta, { flex: 1 }]}>
                {activeThread
                  ? copy.label(activeThread.turnStatus)
                  : copy.zh
                    ? "选择会话"
                    : "Select a thread"}
              </Text>
              <Action
                colors={colors}
                selected={manage}
                onPress={() => setManage(!manage)}
                label={manage ? (copy.zh ? "收起" : "Close") : copy.zh ? "会话管理" : "Manage threads"}
              />
            </View>
          ) : null}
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
          {embedded ? null : threads.length > 0 ? (
            <View style={styles.row}>
              {threads.map((th) => (
                <Pressable
                  key={th.threadId}
                  onPress={() => onSelectThread(th.threadId)}
                  style={[styles.pill, selectedThreadId === th.threadId ? styles.pillActive : null]}
                >
                  <Text style={styles.pillText}>
                    {th.title} · {th.botName} [{copy.label(th.turnStatus)}] ({th.messageCount})
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : (
            <Text style={styles.meta}>{copy.noThreads}</Text>
          )}

          {activeThread ? (
            <View style={{ flexGrow: 1 }}>
              {activeThread.lastError ? (
                <Text accessibilityRole="alert" style={styles.meta}>
                  {copy.error(activeThread.lastError)}
                </Text>
              ) : null}
              <ScrollView
                nestedScrollEnabled
                ref={transcript}
                style={{ maxHeight: compact ? 264 : 432, flexGrow: 1 }}
                contentContainerStyle={{
                  paddingVertical: compact ? ui.xs : ui.md,
                  gap: compact ? ui.xs : ui.sm,
                  minHeight: 204,
                }}
                onContentSizeChange={() => transcript.current?.scrollToEnd({ animated: false })}
              >
                {messages.length === 0 ? (
                  <Text style={styles.meta}>
                    {copy.zh
                      ? `发送消息，开始与 ${activeThread.botName} 共创。`
                      : `Send a message to start working with ${activeThread.botName}.`}
                  </Text>
                ) : (
                  messages.map((msg) => {
                    const cardNote = formatCardSummary(copy, msg.cardJson);
                    return (
                      <View
                        key={msg.id}
                        style={[styles.msgBox, msg.senderKind === "bot" ? null : styles.msgUser]}
                      >
                        <Text style={styles.msgHeader}>
                          {msg.senderKind === "bot" ? activeThread.botName : copy.label(msg.senderKind)}
                        </Text>
                        <Text selectable style={styles.msgBody}>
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

              {showManagement && onDelegateTask && otherBots.length > 0 ? (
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
                      onPress={() => {
                        const text = delegatePrompt.trim();
                        if (!text || !resolvedDelegateTarget) return;
                        onDelegateTask(activeThread.botId, resolvedDelegateTarget, copy.review, text);
                        setDelegatePrompt("");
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
  );
}
