import { usePaneSize } from "./ui/pane-size";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { ScrollView, Text, View } from "react-native";
import type { BotSummary, BotThreadSummaryDto } from "../shared/studio";
import { useStudioCopy } from "./language";
import { Action, PaneHeading } from "./ui/primitives";
import { ui, type Palette } from "./ui/tokens";

export function SectionTitle({
  colors,
  title,
  count,
  icon,
}: {
  colors: Palette;
  title: string;
  count?: number;
  icon: string;
}) {
  const size = usePaneSize();
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: ui.sm,
        paddingHorizontal: ui.sm,
        marginTop: size.gap,
        marginBottom: ui.xs,
        minHeight: ui.xl,
      }}
    >
      <Icon name={icon} size={size.icon} color={colors.foregroundMuted} />
      <Text
        accessibilityRole="header"
        style={{ fontSize: size.caption, color: colors.foregroundMuted, flex: 1, fontWeight: "500" }}
      >
        {title}
      </Text>
      {count !== undefined ? (
        <Text style={{ fontSize: size.caption, color: colors.foregroundMuted }}>{count}</Text>
      ) : null}
    </View>
  );
}

const roleIcons: Record<string, string> = {
  orchestrator: "UserRound",
  architect: "Brain",
  "exploratory-qa": "ListChecks",
  operations: "Activity",
};

export function ThreadList({
  bots,
  colors,
  threads,
  selectedId,
  compact,
  onSelect,
  children,
  summary,
  onShowChat,
  paused,
}: {
  colors: Palette;
  bots: readonly BotSummary[];
  threads: readonly BotThreadSummaryDto[];
  selectedId: string | null;
  compact: boolean;
  onSelect: (id: string) => void;
  summary?: ReactNode;
  children?: (close: () => void) => ReactNode;
  onShowChat?: () => void;
  paused?: boolean;
}) {
  const c = useStudioCopy();
  const [expanded, setExpanded] = useState(false);
  const icons = new Map(bots.map((b) => [b.id, roleIcons[b.roleTemplateId] ?? "Bot"]));
  const byBot = new Map<string, BotThreadSummaryDto[]>();
  for (const thread of threads) {
    const group = byBot.get(thread.botId);
    if (group) group.push(thread);
    else byBot.set(thread.botId, [thread]);
  }
  return (
    <View style={compact ? undefined : { flex: 1, minHeight: 0 }}>
      <PaneHeading
        colors={colors}
        title={c.zh ? "会话列表" : "Conversations"}
        icon="MessagesSquare"
        detail={paused ? c.paused : c.zh ? threads.length + " 个会话" : String(threads.length)}
      >
        {compact ? (
          <Action
            colors={colors}
            icon={expanded ? "ChevronUp" : "ChevronDown"}
            label={expanded ? (c.zh ? "收起" : "Close") : c.zh ? "目录" : "Browse"}
            onPress={() => setExpanded(!expanded)}
          />
        ) : null}
      </PaneHeading>
      {!compact || expanded ? summary : null}
      {!compact || expanded ? (
        <ScrollView
          nestedScrollEnabled
          style={compact ? { maxHeight: ui.compactTranscript } : { flex: 1, minHeight: 0 }}
          contentContainerStyle={{ paddingHorizontal: ui.sm, paddingBottom: ui.sm }}
        >
          {[...byBot].map(([id, group]) => (
            <View key={id}>
              <SectionTitle colors={colors} icon={icons.get(id) ?? "Bot"} title={group[0]!.botName} />
              <View style={{ paddingLeft: ui.lg }}>
                {group.map((t) => (
                  <Action
                    key={t.threadId}
                    colors={colors}
                    dense={!compact}
                    icon={t.status !== "active" ? "Archive" : "MessageSquare"}
                    label={t.title}
                    trailing={
                      t.status !== "active"
                        ? c.label(t.status)
                        : t.turnStatus !== "idle"
                          ? c.label(t.turnStatus)
                          : String(t.messageCount)
                    }
                    selected={t.threadId === selectedId}
                    onPress={() => {
                      setExpanded(false);
                      onSelect(t.threadId);
                    }}
                  />
                ))}
              </View>
            </View>
          ))}
          {!threads.length ? (
            onShowChat && !paused ? (
              <Action
                colors={colors}
                label={c.newThread}
                icon="Plus"
                onPress={() => {
                  setExpanded(false);
                  onShowChat();
                }}
              />
            ) : (
              <Text style={{ padding: ui.md, color: colors.foregroundMuted }}>{c.noThreads}</Text>
            )
          ) : null}
          {children?.(() => setExpanded(false))}
        </ScrollView>
      ) : null}
    </View>
  );
}
