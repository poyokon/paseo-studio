import { useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type {
  BotMessageViewDto,
  BotSummary,
  BotThreadSummaryDto,
} from "../shared/studio";

export interface BotChatPanelProps {
  title: string;
  bots: readonly BotSummary[];
  threads: readonly BotThreadSummaryDto[];
  selectedThreadId: string | null;
  messages: readonly BotMessageViewDto[];
  activeThread: BotThreadSummaryDto | null;
  onSelectThread: (threadId: string) => void;
  onCreateThread: (botId: string, title: string) => void;
  onSendMessage: (threadId: string, body: string) => void;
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

function formatCardSummary(cardJson: string | null): string | null {
  if (!cardJson) return null;
  try {
    const parsed = JSON.parse(cardJson) as {
      kind?: string;
      card?: { title?: string; status?: string; summary?: string; options?: Array<{ label?: string }> };
    };
    if (parsed.kind === "reply" && parsed.card) {
      return `[Card: ${parsed.card.title ?? "Summary"}${parsed.card.status ? ` · ${parsed.card.status}` : ""}] ${parsed.card.summary ?? ""}`.trim();
    }
    if (parsed.kind === "choices" && parsed.card?.options) {
      const labels = parsed.card.options.map((o) => o.label).filter(Boolean).join(" / ");
      return `[Choices: ${labels}]`;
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
  onHandoffThread,
  onDelegateTask,
  colors,
  fontSize,
}: BotChatPanelProps) {
  const [selectedBotId, setSelectedBotId] = useState<string>(bots[0]?.id ?? "");
  const [newThreadTitle, setNewThreadTitle] = useState("");
  const [draftMessage, setDraftMessage] = useState("");
  const [delegateTargetBotId, setDelegateTargetBotId] = useState<string>("");
  const [delegatePrompt, setDelegatePrompt] = useState("");

  const resolvedBotId =
    bots.some((b) => b.id === selectedBotId) ? selectedBotId : (bots[0]?.id ?? "");
  const otherBots = bots.filter((b) => b.id !== (activeThread?.botId ?? resolvedBotId));
  const resolvedDelegateTarget =
    otherBots.some((b) => b.id === delegateTargetBotId)
      ? delegateTargetBotId
      : (otherBots[0]?.id ?? "");

  const isRunning = activeThread?.turnStatus === "running";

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
      primaryBtn: {
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 8,
        backgroundColor: colors.accent,
      },
      primaryBtnText: {
        color: colors.accentForeground,
        fontSize: fontSize?.sm ?? 13,
        fontWeight: "600" as const,
      },
      msgBox: {
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
        marginBottom: 8,
      },
      msgBot: {
        backgroundColor: colors.surface2,
      },
      msgHeader: {
        color: colors.foregroundMuted,
        fontSize: fontSize?.sm ?? 11,
        marginBottom: 4,
      },
      msgBody: {
        color: colors.foreground,
        fontSize: fontSize?.sm ?? 13,
      },
    }),
    [colors, fontSize],
  );

  return (
    <View style={styles.card}>
      <Text style={styles.heading}>{title}</Text>
      {bots.length === 0 ? (
        <Text style={styles.meta}>
          Instantiate a Bot in Control Tower first to start Space-isolated conversations.
        </Text>
      ) : (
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
            placeholder="New thread title (e.g. Architecture Co-Creation)"
            placeholderTextColor={colors.foregroundMuted}
            style={styles.input}
          />
          <View style={styles.row}>
            <Pressable
              onPress={() => {
                if (!resolvedBotId) return;
                const cleanTitle = newThreadTitle.trim() || "New Bot Thread";
                onCreateThread(resolvedBotId, cleanTitle);
                setNewThreadTitle("");
              }}
              style={styles.pill}
            >
              <Text style={styles.pillText}>+ Start Thread</Text>
            </Pressable>
            {activeThread?.projectId && activeThread.status === "active" && onHandoffThread ? (
              <Pressable
                onPress={() =>
                  onHandoffThread(
                    activeThread.projectId!,
                    activeThread.botId,
                    `${activeThread.title} (Cont.)`,
                    `Continued from ${activeThread.threadId} with ${messages.length} prior message(s).`,
                  )
                }
                style={styles.pill}
              >
                <Text style={styles.pillText}>Handoff to New Thread</Text>
              </Pressable>
            ) : null}
          </View>

          {threads.length > 0 ? (
            <View style={styles.row}>
              {threads.map((th) => (
                <Pressable
                  key={th.threadId}
                  onPress={() => onSelectThread(th.threadId)}
                  style={[styles.pill, selectedThreadId === th.threadId ? styles.pillActive : null]}
                >
                  <Text style={styles.pillText}>
                    {th.title} · {th.botName} [{th.turnStatus}] ({th.messageCount})
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : (
            <Text style={styles.meta}>No threads yet. Start one above.</Text>
          )}

          {activeThread ? (
            <View>
              <Text style={styles.meta}>
                Active: {activeThread.title} · Status: {activeThread.status} · Turn:{" "}
                {activeThread.turnStatus}
                {activeThread.lastError ? ` · Error: ${activeThread.lastError}` : ""}
              </Text>

              {messages.length === 0 ? (
                <Text style={styles.meta}>Send a message to begin co-creating with {activeThread.botName}.</Text>
              ) : (
                messages.map((msg) => {
                  const cardNote = formatCardSummary(msg.cardJson);
                  return (
                    <View
                      key={msg.id}
                      style={[styles.msgBox, msg.senderKind === "bot" ? styles.msgBot : null]}
                    >
                      <Text style={styles.msgHeader}>
                        {msg.senderKind.toUpperCase()} · {msg.senderId}
                      </Text>
                      <Text style={styles.msgBody}>{msg.body}</Text>
                      {cardNote ? <Text style={styles.meta}>{cardNote}</Text> : null}
                    </View>
                  );
                })
              )}

              {activeThread.status === "active" ? (
                <View>
                  <TextInput
                    value={draftMessage}
                    onChangeText={setDraftMessage}
                    placeholder={
                      isRunning
                        ? "Bot is thinking..."
                        : `Message ${activeThread.botName}...`
                    }
                    placeholderTextColor={colors.foregroundMuted}
                    multiline
                    style={styles.input}
                  />
                  <View style={styles.row}>
                    <Pressable
                      onPress={() => {
                        if (isRunning) return;
                        const text = draftMessage.trim();
                        if (!text) return;
                        onSendMessage(activeThread.threadId, text);
                        setDraftMessage("");
                      }}
                      style={styles.primaryBtn}
                    >
                      <Text style={styles.primaryBtnText}>
                        {isRunning ? "Bot Thinking..." : "Send Message"}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : (
                <Text style={styles.meta}>
                  This thread is {activeThread.status} (readonly). Select or start an active thread to send messages.
                </Text>
              )}

              {onDelegateTask && otherBots.length > 0 ? (
                <View style={{ marginTop: 8 }}>
                  <Text style={styles.meta}>Intra-Space Cross-Bot Delegation:</Text>
                  <View style={styles.row}>
                    {otherBots.map((bot) => (
                      <Pressable
                        key={bot.id}
                        onPress={() => setDelegateTargetBotId(bot.id)}
                        style={[
                          styles.pill,
                          resolvedDelegateTarget === bot.id ? styles.pillActive : null,
                        ]}
                      >
                        <Text style={styles.pillText}>Delegate → {bot.name}</Text>
                      </Pressable>
                    ))}
                  </View>
                  <TextInput
                    value={delegatePrompt}
                    onChangeText={setDelegatePrompt}
                    placeholder="Specialist delegation instructions..."
                    placeholderTextColor={colors.foregroundMuted}
                    style={styles.input}
                  />
                  <View style={styles.row}>
                    <Pressable
                      onPress={() => {
                        const text = delegatePrompt.trim();
                        if (!text || !resolvedDelegateTarget) return;
                        onDelegateTask(
                          activeThread.botId,
                          resolvedDelegateTarget,
                          "Specialist Review",
                          text,
                        );
                        setDelegatePrompt("");
                      }}
                      style={styles.pill}
                    >
                      <Text style={styles.pillText}>Dispatch Delegation</Text>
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
