import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { readWorkerLogRpc, type SessionUsage, type ThreadTask, type WorkerLog } from "../shared/studio";
import { useStudioCopy } from "./language";
import { Action, PaneHeading } from "./ui/primitives";
import { ui, type Palette } from "./ui/tokens";
import { SectionTitle } from "./thread-list";

export function shortCount(value: number | null | undefined) {
  if (value == null) return "—";
  return new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

const row = { flexDirection: "row" as const, alignItems: "center" as const, gap: ui.xs };
export function UsageRow({
  colors,
  usage,
  worker = false,
}: {
  colors: Palette;
  usage?: Pick<SessionUsage, "input" | "cached" | "output"> & Partial<SessionUsage>;
  worker?: boolean;
}) {
  const c = useStudioCopy();
  const partial = usage?.sessions != null && usage.reported !== usage.sessions;
  const labels = c.zh ? ["入", "缓", "出"] : ["In", "Cache", "Out"];
  const counts = [usage?.input, usage?.cached, usage?.output];
  const exact = counts.map((n) => (n == null ? "—" : n.toLocaleString())).join(" / ");
  return (
    <View
      style={{
        paddingHorizontal: ui.md,
        paddingVertical: ui.sm,
        gap: ui.xs,
        borderBottomWidth: ui.stroke,
        borderColor: colors.border,
      }}
    >
      <View style={row}>
        <Icon name="ChartNoAxesColumn" size={14} color={colors.foregroundMuted} />
        <Text style={{ color: colors.foregroundMuted, fontSize: 12, flexShrink: 1 }}>
          {worker ? (c.zh ? "本次用量" : "Worker tokens") : c.zh ? "会话总计" : "Thread tokens"}
          {partial ? (c.zh ? " · 部分上报" : " · partial") : ""}
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginLeft: "auto" }}>Token</Text>
      </View>
      <View
        accessible
        accessibilityLabel={(c.zh ? "输入 / 缓存 / 输出 " : "Input / cached / output ") + exact}
        style={[row, { justifyContent: "space-between", flexWrap: "wrap" }]}
      >
        {labels.map((label, i) => (
          <View key={label} style={row}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{label}</Text>
            <Text
              style={{
                fontWeight: "600",
                fontSize: 12,
                color: colors.foreground,
                backgroundColor: colors.surface2,
                borderRadius: ui.medium,
                paddingHorizontal: ui.xs,
                paddingVertical: ui.xs,
              }}
            >
              {shortCount(counts[i])}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}
export function WorkerList({
  colors,
  tasks,
  selectedId,
  onSelect,
}: {
  colors: Palette;
  tasks: readonly ThreadTask[];
  selectedId?: string;
  onSelect: (id: string) => void;
}) {
  const c = useStudioCopy();
  return (
    <>
      <SectionTitle
        icon="Radio"
        title={c.zh ? "执行会话 · Workers" : "Workers"}
        colors={colors}
        count={tasks.length}
      />
      {tasks.length === 0 ? (
        <Text style={{ padding: ui.sm, fontSize: 12, color: colors.foregroundMuted }}>
          {c.zh ? "暂无执行记录" : "No executions yet"}
        </Text>
      ) : null}
      {tasks
        .slice()
        .reverse()
        .map((t, index) => (
          <Action
            key={t.id}
            dense
            colors={colors}
            icon={
              t.stage === "failed"
                ? "CircleAlert"
                : t.stage === "canceled"
                  ? "Ban"
                  : t.stage === "awaiting_decision"
                    ? "Clock"
                    : ["completed", "delivered"].includes(t.stage)
                      ? "CircleCheck"
                      : "Activity"
            }
            label={t.title}
            hint={
              (t.kind === "run" ? (c.zh ? "开发助手" : "Developer") : t.owner) +
              " · " +
              c.label(t.stage) +
              "  #" +
              (tasks.length - index)
            }
            selected={selectedId === t.id}
            onPress={() => onSelect(t.id)}
          />
        ))}
    </>
  );
}

export function WorkerConversation({
  task,
  spaceId,
  colors,
  onBack,
  onDetail,
}: {
  task: ThreadTask;
  spaceId: string;
  colors: Palette;
  onBack: () => void;
  onDetail: () => void;
}) {
  const c = useStudioCopy();
  const read = useRpc(readWorkerLogRpc);
  const [log, setLog] = useState<WorkerLog>();
  const [failedAttempt, setFailedAttempt] = useState<number>();
  const [attempt, retry] = useState(0);
  const active = ["worktree", "coding", "running", "queued"].includes(task.stage);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      try {
        const next = await read({ spaceId, threadId: task.threadId, taskId: task.id });
        if (alive) {
          setLog(next);
          setFailedAttempt(undefined);
        }
      } catch {
        if (alive) setFailedAttempt(attempt);
      } finally {
        if (alive && active) timer = setTimeout(() => void refresh(), 3000);
      }
    }
    void refresh();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [active, spaceId, task.id, task.threadId, attempt, read]);
  const muted = { fontSize: 12, color: colors.foregroundMuted };
  const ink = { fontSize: 14, lineHeight: 22, color: colors.foreground };
  const role = task.kind === "run" ? (c.zh ? "开发助手" : "Developer") : task.owner;
  const events = log?.entries ?? [];
  const clock = (s: string) =>
    new Date(s).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  return (
    <>
      <PaneHeading colors={colors} title={task.title} icon="Radio">
        <Action
          dense
          colors={colors}
          label={c.zh ? "详情" : "Details"}
          icon="PanelRight"
          onPress={onDetail}
        />
      </PaneHeading>
      <View style={[row, { justifyContent: "space-between", paddingHorizontal: ui.xs }]}>
        <Action
          dense
          colors={colors}
          icon="ArrowLeft"
          label={c.zh ? "返回主会话" : "Back to chat"}
          onPress={onBack}
        />
        <Text style={{ ...muted, paddingRight: ui.sm, flexShrink: 1 }}>
          {role} · {c.label(task.stage)}
        </Text>
      </View>
      <UsageRow worker colors={colors} usage={log} />
      <ScrollView
        nestedScrollEnabled
        style={{ maxHeight: 510 }}
        contentContainerStyle={{ padding: ui.lg, gap: ui.lg }}
      >
        <View
          style={{ gap: ui.xs, backgroundColor: colors.surface2, padding: ui.md, borderRadius: ui.medium }}
        >
          <View style={row}>
            <Icon name="ClipboardList" size={14} color={colors.foregroundMuted} />
            <Text style={muted}>
              {c.zh ? "任务要求" : "Assignment"} · {clock(task.startedAt)}
            </Text>
          </View>
          <Text selectable style={ink}>
            {log?.instructions ?? task.title}
          </Text>
        </View>
        {failedAttempt === attempt ? (
          <Action
            colors={colors}
            icon="RefreshCw"
            label={c.zh ? "读取失败，重试" : "Could not load. Retry"}
            onPress={() => retry((n) => n + 1)}
          />
        ) : !log ? (
          <Text style={muted}>{c.zh ? "正在读取记录…" : "Loading…"}</Text>
        ) : null}
        {log?.truncated ? (
          <Text style={muted}>{c.zh ? "仅显示最近的执行记录" : "Showing recent entries"}</Text>
        ) : null}
        {events.map((e, i) =>
          e.kind === "tool" ? (
            <View key={i} style={[row, { gap: ui.sm }]}>
              <Icon name="Wrench" size={15} color={colors.foregroundMuted} />
              <Text style={{ ...ink, flex: 1 }}>{e.text}</Text>
              <Text style={muted}>{c.label(e.status ?? "")}</Text>
              <Text style={muted}>{clock(e.at)}</Text>
            </View>
          ) : (
            <View key={i} style={{ gap: ui.xs }}>
              <View style={row}>
                <Icon name="Bot" size={15} color={colors.foregroundMuted} />
                <Text style={muted}>
                  {role} · {clock(e.at)}
                </Text>
              </View>
              <Text selectable style={ink}>
                {e.text}
              </Text>
            </View>
          ),
        )}
        {log && !events.length ? (
          <Text selectable style={ink}>
            {task.receipt ??
              (active
                ? c.zh
                  ? "等待执行消息…"
                  : "Waiting for messages…"
                : c.zh
                  ? "未留存执行消息，可在详情中查看阶段记录。"
                  : "No messages saved. See details for recorded steps.")}
          </Text>
        ) : null}
        {task.error ? (
          <Text selectable style={ink}>
            {c.error(task.error)}
          </Text>
        ) : null}
      </ScrollView>
    </>
  );
}
