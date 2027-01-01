import { usePaneSize } from "./ui/pane-size";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { readWorkerLogRpc, type SessionUsage, type ThreadTask, type WorkerLog } from "../shared/studio";
import { useStudioCopy } from "./language";
import { Action, PaneHeading } from "./ui/primitives";
import { ui, type Palette } from "./ui/tokens";
import { SectionTitle } from "./thread-list";

function tokenCount(value: number | null | undefined) {
  if (value == null) return "—";
  return value.toLocaleString("en-US");
}

const row = { flexDirection: "row" as const, alignItems: "center" as const, gap: ui.xs };
export function UsageRow({
  colors,
  usage,
  worker = false,
}: {
  colors: Palette;
  usage?: Pick<SessionUsage, "input" | "cached" | "output"> &
    Partial<SessionUsage> & { cumulative?: boolean };
  worker?: boolean;
}) {
  const c = useStudioCopy();
  const size = usePaneSize();
  const partial = usage?.sessions != null && usage.reported !== usage.sessions;
  const labels = c.zh ? ["输入", "其中缓存", "输出"] : ["Input", "Cached", "Output"];
  const counts = [usage?.input, usage?.cached, usage?.output];
  const exact = counts.map(tokenCount).join(" / ");
  return (
    <View
      style={{
        paddingHorizontal: ui.md,
        paddingVertical: size.gap,
        gap: ui.xs,
        borderBottomWidth: ui.stroke,
        borderColor: colors.border,
      }}
    >
      <View style={row}>
        <Icon name="ChartNoAxesColumn" size={size.icon} color={colors.foregroundMuted} />
        <Text style={{ color: colors.foregroundMuted, fontSize: size.caption, flexShrink: 1 }}>
          {worker
            ? usage?.cumulative === false && counts.some((n) => n != null)
              ? c.zh
                ? "仅最近调用"
                : "Last call only"
              : c.zh
                ? "执行累计"
                : "Worker total"
            : c.zh
              ? "会话总计"
              : "Thread total"}
          {partial ? (c.zh ? " · 部分上报" : " · partial") : ""}
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: size.caption, marginLeft: "auto" }}>
          Token
        </Text>
      </View>
      <View
        accessible
        accessibilityLabel={(c.zh ? "输入 / 缓存 / 输出 " : "Input / cached / output ") + exact}
        style={[
          row,
          {
            justifyContent: worker ? "flex-start" : "space-between",
            gap: worker ? size.section : ui.xs,
            flexWrap: "wrap",
          },
        ]}
      >
        {labels.map((label, i) => (
          <View key={label} style={{ alignItems: "flex-start", gap: ui.xs, minWidth: 0 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: size.caption }}>{label}</Text>
            <Text
              style={{
                fontWeight: "600",
                fontSize: size.body,
                color: colors.foreground,
                backgroundColor: colors.surface2,
                borderRadius: ui.medium,
                paddingHorizontal: ui.xs,
                paddingVertical: ui.xs,
              }}
            >
              {tokenCount(counts[i])}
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
  const size = usePaneSize();
  return (
    <>
      <SectionTitle
        icon="Radio"
        title={c.zh ? "执行会话 · Workers" : "Workers"}
        colors={colors}
        count={tasks.length}
      />
      {tasks.length === 0 ? (
        <Text style={{ padding: ui.sm, fontSize: size.caption, color: colors.foregroundMuted }}>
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

const clock = (s: string) =>
  new Date(s).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
type Entry = WorkerLog["entries"][number];

function groupActivity(events: Entry[]) {
  const groups: ({ kind: "tools"; calls: Entry[] } | Entry)[] = [];
  for (const event of events) {
    const previous = groups.at(-1);
    if (event.kind !== "tool") groups.push(event);
    else if (previous?.kind === "tools") previous.calls.push(event);
    else groups.push({ kind: "tools", calls: [event] });
  }
  return groups;
}

function toolSummary(calls: Entry[], zh: boolean) {
  const commands = calls.filter((e) => e.text === "shell" || e.text === "exec_command").length;
  const patches = calls.filter((e) => e.text === "apply_patch").length;
  const other = calls.length - commands - patches;
  const parts: string[] = [];
  const add = (n: number, cn: string, en: string) => {
    if (n) parts.push(zh ? n + " " + cn : n + " " + en + (n === 1 ? "" : "s"));
  };
  add(commands, "条命令", "command");
  add(patches, "次补丁操作", "patch operation");
  add(other, commands || patches ? "次其他调用" : "次工具调用", "tool call");
  for (const [status, label] of [
    ["running", "运行中"],
    ["failed", "失败"],
    ["canceled", "已取消"],
  ] as const) {
    const count = calls.filter((e) => e.status === status).length;
    if (count) parts.push(count + " " + (zh ? "项" + label : status));
  }
  return parts.join(" · ");
}

function ToolGroup({ calls, colors }: { calls: Entry[]; colors: Palette }) {
  const [expanded, setExpanded] = useState(false);
  const c = useStudioCopy();
  const size = usePaneSize();
  const muted = { fontSize: size.caption, color: colors.foregroundMuted };
  return (
    <View style={{ gap: ui.xs }}>
      <Action
        dense
        colors={colors}
        expanded={expanded}
        icon={expanded ? "ChevronDown" : "ChevronRight"}
        label={toolSummary(calls, c.zh)}
        onPress={() => setExpanded((value) => !value)}
      />
      {expanded
        ? calls.map((e, i) => (
            <View key={i} style={[row, { gap: size.gap, paddingLeft: size.pad, paddingVertical: ui.xs }]}>
              <Icon name="Wrench" size={size.icon} color={colors.foregroundMuted} />
              <Text
                selectable
                style={{ fontSize: size.body, lineHeight: size.line, color: colors.foreground, flex: 1 }}
              >
                {e.text}
              </Text>
              {e.status === "completed" ? (
                <Icon name="CircleCheck" size={size.icon} color={colors.accent} />
              ) : null}
              <Text style={muted}>{c.label(e.status ?? "")}</Text>
              <Text style={muted}>{clock(e.at)}</Text>
            </View>
          ))
        : null}
    </View>
  );
}

export function WorkerConversation({
  fill,
  task,
  spaceId,
  colors,
  onBack,
  onDetail,
}: {
  fill?: boolean;
  task: ThreadTask;
  spaceId: string;
  colors: Palette;
  onBack: () => void;
  onDetail: () => void;
}) {
  const c = useStudioCopy();
  const size = usePaneSize();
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
  const muted = { fontSize: size.caption, color: colors.foregroundMuted };
  const ink = { fontSize: size.body, lineHeight: size.line, color: colors.foreground };
  const role = task.kind === "run" ? (c.zh ? "开发助手" : "Developer") : task.owner;
  const events = log?.entries ?? [];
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
        style={fill ? { flex: 1, minHeight: 0 } : { maxHeight: ui.embeddedTranscript }}
        contentContainerStyle={{ padding: size.section, gap: size.section }}
      >
        <View
          style={{ gap: ui.xs, backgroundColor: colors.surface2, padding: ui.md, borderRadius: ui.medium }}
        >
          <View style={row}>
            <Icon name="ClipboardList" size={size.icon} color={colors.foregroundMuted} />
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
        {groupActivity(events).map((e, i) =>
          e.kind === "tools" ? (
            <ToolGroup key={task.id + ":" + i + ":" + e.calls[0]!.at} calls={e.calls} colors={colors} />
          ) : (
            <View key={i} style={{ gap: ui.xs }}>
              <View style={row}>
                <Icon name="Bot" size={size.icon} color={colors.foregroundMuted} />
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
