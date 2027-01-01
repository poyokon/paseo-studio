import { usePaneSize } from "./ui/pane-size";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { BotMessageViewDto, ThreadTask } from "../shared/studio";
import { useStudioCopy } from "./language";
import { Action, PaneHeading } from "./ui/primitives";
import { type Palette, ui } from "./ui/tokens";

export function conversationItems(messages: readonly BotMessageViewDto[], tasks: readonly ThreadTask[]) {
  const receipts = new Set(
    tasks
      .filter((t) => t.kind === "delegation" && t.receipt && t.receipt.length < 2000)
      .map((t) => "receipt_" + t.id),
  );
  return [
    ...messages
      .filter((m) => m.senderKind !== "system" || !receipts.has(m.id))
      .map((message) => ({ at: message.createdAt, message })),
    ...tasks.map((task) => ({ at: task.startedAt, task })),
  ].sort((a, b) => a.at.localeCompare(b.at));
}

const stamp = (at: string) =>
  new Date(at).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
function stageIcon(stage: string) {
  switch (stage) {
    case "failed":
      return "CircleAlert";
    case "canceled":
      return "Ban";
    case "completed":
    case "delivered":
      return "CircleCheck";
    case "awaiting_decision":
    case "queued":
      return "Clock";
    default:
      return "Activity";
  }
}
function stageLabel(stage: string, c: ReturnType<typeof useStudioCopy>, historical = false) {
  if (historical && c.zh) {
    if (stage === "coding") return "实现代码";
    if (stage === "verifying") return "运行检查";
    if (stage === "queued") return "任务入队";
    if (stage === "running") return "开始执行";
  }
  if (stage === "preview") return c.zh ? "生成预览" : "Building preview";
  return c.label(stage);
}
const row = { flexDirection: "row" as const, alignItems: "center" as const, gap: ui.sm };
function useTaskStyles() {
  const size = usePaneSize();
  return {
    size,
    body: { fontSize: size.body, lineHeight: size.line, flexShrink: 1 },
    small: { fontSize: size.caption, lineHeight: size.captionLine, flexShrink: 1 },
  };
}
type ItemProps = { task: ThreadTask; colors: Palette };
export function TaskCard({
  task,
  colors,
  selected,
  onSelect,
}: ItemProps & { selected: boolean; onSelect: () => void }) {
  const c = useStudioCopy();
  const { size, body, small } = useTaskStyles();
  const [expanded, setExpanded] = useState(false);
  const muted = { ...small, color: colors.foregroundMuted };
  const state = stageLabel(task.stage, c);
  const details = task.error ? c.error(task.error) : task.receipt;
  return (
    <View
      style={{
        borderWidth: ui.stroke,
        borderRadius: ui.large,
        borderColor: selected ? colors.accent : colors.border,
        overflow: "hidden",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected }}
        onPress={onSelect}
        style={({ pressed }) => ({
          padding: ui.md,
          gap: ui.sm,
          backgroundColor: pressed || selected ? colors.surface2 : colors.surface1,
        })}
      >
        <View style={row}>
          <Icon name={task.kind === "run" ? "GitBranch" : "UserRound"} color={colors.foreground} size={16} />
          <Text style={{ ...body, color: colors.foreground, fontWeight: "600", flex: 1 }} numberOfLines={2}>
            {task.title}
          </Text>
          <Icon name="PanelRight" color={colors.foregroundMuted} size={size.icon} />
        </View>
        <View style={row}>
          <Text style={{ ...muted, flex: 1 }} numberOfLines={1}>
            {task.kind === "run" ? (c.zh ? "开发助手" : "Developer") : task.owner}
          </Text>
          <Icon name={stageIcon(task.stage)} color={colors.foreground} size={size.icon} />
          <Text style={{ ...small, color: colors.foreground }}>{state}</Text>
        </View>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        style={[
          row,
          {
            paddingHorizontal: ui.md,
            minHeight: size.target,
            borderTopWidth: ui.stroke,
            borderColor: colors.border,
          },
        ]}
      >
        <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={size.icon} color={colors.foregroundMuted} />
        <Text style={{ ...muted, flex: 1 }}>
          {expanded
            ? c.zh
              ? "收起过程"
              : "Hide steps"
            : (c.zh ? "执行过程" : "Steps") + " · " + task.steps.length}
        </Text>
        <Text style={muted}>{stamp(task.updatedAt)}</Text>
      </Pressable>
      {expanded ? (
        <View style={{ paddingHorizontal: ui.md, paddingBottom: ui.md, gap: ui.sm }}>
          <Text style={muted}>
            {task.steps.map((s, i) => stageLabel(s.stage, c, i < task.steps.length - 1)).join("  →  ")}
          </Text>
          {details ? (
            <Text selectable style={{ ...body, color: colors.foreground }}>
              {details}
            </Text>
          ) : null}
          {task.kind === "run" ? (
            <Text style={muted}>
              {c.changed} · {task.files.length}　{c.zh ? "检查" : "Checks"} · {task.checks.length}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function Section({
  icon,
  title,
  colors,
  children,
}: {
  icon: string;
  title: string;
  colors: Palette;
  children: ReactNode;
}) {
  const { size, small } = useTaskStyles();
  return (
    <View style={{ gap: size.gap, borderTopWidth: ui.stroke, borderColor: colors.border, paddingTop: ui.sm }}>
      <View style={row}>
        <Icon name={icon} size={size.icon} color={colors.foregroundMuted} />
        <Text style={{ ...small, color: colors.foregroundMuted, fontWeight: "600" }}>{title}</Text>
      </View>
      {children}
    </View>
  );
}

function Detail({ task, colors, fill }: ItemProps & { fill?: boolean }) {
  const c = useStudioCopy();
  const { size, body, small } = useTaskStyles();
  const [failed, setFailed] = useState(false);
  const ink = { ...body, color: colors.foreground };
  const muted = { ...small, color: colors.foregroundMuted };
  const preview = task.previewUrl;
  const isRun = task.kind === "run";
  return (
    <>
      <ScrollView
        nestedScrollEnabled
        style={fill ? { flex: 1, minHeight: 0 } : { maxHeight: ui.embeddedTranscript }}
        contentContainerStyle={{ paddingHorizontal: size.pad, paddingVertical: size.gap, gap: size.pad }}
      >
        <View style={{ gap: ui.sm }}>
          <Text style={{ ...ink, fontWeight: "600" }}>{task.title}</Text>
          <View style={row}>
            <Icon name={isRun ? "Bot" : "UserRound"} size={size.icon} color={colors.foregroundMuted} />
            <Text selectable style={muted}>
              {isRun ? (c.zh ? "开发助手 · " : "Developer · ") : ""}
              {task.owner}
            </Text>
          </View>
        </View>
        <Section icon="ListChecks" colors={colors} title={c.zh ? "执行步骤" : "Progress"}>
          {task.steps.map((step, i) => {
            const last = i === task.steps.length - 1;
            const color = last ? colors.foreground : colors.foregroundMuted;
            return (
              <View key={i} style={[row, { minHeight: 21 }]}>
                <Icon
                  name={
                    last ? stageIcon(step.stage) : task.steps[i + 1]?.stage === "failed" ? "Minus" : "Check"
                  }
                  size={size.icon}
                  color={color}
                />
                <Text style={{ ...body, color, flex: 1, fontWeight: last ? "600" : "400" }}>
                  {stageLabel(step.stage, c, !last)}
                </Text>
                <Text style={muted}>{stamp(step.at)}</Text>
              </View>
            );
          })}
        </Section>
        {task.error ? (
          <Section icon="CircleAlert" colors={colors} title={c.errorTitle}>
            <Text selectable style={ink}>
              {c.error(task.error)}
            </Text>
          </Section>
        ) : null}
        {task.receipt ? (
          <Section icon="FileCheck" colors={colors} title={c.zh ? "任务回执" : "Receipt"}>
            <Text selectable style={ink}>
              {task.receipt}
            </Text>
          </Section>
        ) : null}
        {isRun ? (
          <>
            <Section
              icon="GitBranch"
              colors={colors}
              title={(c.zh ? "代码变更" : "Changes") + " · " + task.files.length}
            >
              {task.branch ? (
                <Text selectable style={muted}>
                  {task.branch}
                  {task.commit ? " · " + task.commit.slice(0, 8) : ""}
                </Text>
              ) : null}
              {task.files.map((f) => (
                <Text selectable key={f} style={ink}>
                  {f}
                </Text>
              ))}
            </Section>
            <Section icon="ListChecks" colors={colors} title={c.zh ? "检查结果" : "Checks"}>
              {!task.checks.length ? (
                <Text style={muted}>{c.zh ? "暂无检查记录" : "No results yet"}</Text>
              ) : null}
              {task.checks.map((check, i) => (
                <View key={i} style={row}>
                  <Icon
                    name={
                      check.outcome === "passed"
                        ? "CircleCheck"
                        : check.outcome === "failed"
                          ? "CircleAlert"
                          : "Circle"
                    }
                    size={size.icon}
                    color={colors.foreground}
                  />
                  <Text style={{ ...ink, flex: 1 }}>
                    {check.kind === "arch_lint"
                      ? c.zh
                        ? "静态检查"
                        : "Lint"
                      : check.kind === "integration_test"
                        ? c.zh
                          ? "集成测试"
                          : "Integration tests"
                        : check.kind}
                    {check.count > 0 ? " · " + check.count : ""}
                  </Text>
                  <Text style={muted}>
                    {check.outcome === "passed"
                      ? c.zh
                        ? "通过"
                        : "Passed"
                      : check.outcome === "failed"
                        ? c.failed
                        : c.zh
                          ? "未验证"
                          : "Unverified"}
                  </Text>
                </View>
              ))}
            </Section>
          </>
        ) : null}
      </ScrollView>
      {isRun ? (
        <View style={{ padding: ui.md, borderTopWidth: ui.stroke, borderTopColor: colors.border }}>
          {preview && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(preview) ? (
            <>
              <Action
                colors={colors}
                icon="ExternalLink"
                primary
                label={c.zh ? "打开预览" : "Open preview"}
                onPress={() => {
                  setFailed(false);
                  void openExternalUrl(preview).catch(() => setFailed(true));
                }}
              />

              {failed ? (
                <Text selectable accessibilityRole="alert" style={ink}>
                  {c.zh ? "无法打开，请在运行主机访问此地址。" : "Open this address on the host."} {preview}
                </Text>
              ) : null}
            </>
          ) : (
            <Text style={muted}>{c.zh ? "暂无可用预览" : "No active preview"}</Text>
          )}
        </View>
      ) : null}
    </>
  );
}

export function TaskInspector({
  fill,
  colors,
  tasks,
  selected,
  onSelect,
  onClose,
}: {
  colors: Palette;
  fill?: boolean;
  tasks: readonly ThreadTask[];
  selected?: ThreadTask;
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const c = useStudioCopy();
  const { body, small } = useTaskStyles();
  const index = selected ? tasks.indexOf(selected) : -1;
  return (
    <>
      <PaneHeading colors={colors} title={c.zh ? "执行详情" : "Execution"} icon="Activity">
        <Action
          colors={colors}
          label={c.zh ? "收起" : "Close"}
          icon="PanelRightClose"
          dense
          onPress={onClose}
        />
      </PaneHeading>
      {tasks.length > 1 ? (
        <View style={[row, { justifyContent: "space-between", paddingHorizontal: ui.xs }]}>
          <Action
            colors={colors}
            dense
            disabled={index <= 0}
            label={c.zh ? "上一项" : "Prev"}
            icon="ChevronLeft"
            onPress={() => onSelect(tasks[index - 1]!.id)}
          />
          <Text style={{ ...small, color: colors.foregroundMuted }}>
            {index + 1} / {tasks.length}
          </Text>
          <Action
            colors={colors}
            dense
            disabled={index + 1 >= tasks.length}
            label={c.zh ? "下一项" : "Next"}
            icon="ChevronRight"
            onPress={() => onSelect(tasks[index + 1]!.id)}
          />
        </View>
      ) : null}
      {selected ? (
        <Detail fill={fill} key={selected.id} task={selected} colors={colors} />
      ) : (
        <Text style={{ ...body, padding: ui.lg, color: colors.foregroundMuted }}>
          {c.zh
            ? "本会话暂无任务。委派任务或执行里程碑后，可在这里查看进度。"
            : "No tasks here yet. Progress appears after a delegation or milestone dispatch."}
        </Text>
      )}
    </>
  );
}
