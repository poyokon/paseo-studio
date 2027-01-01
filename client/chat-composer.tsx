import { usePaneSize } from "./ui/pane-size";
import { useRpc } from "@getpaseo/plugin/client";
import { useRef, useState } from "react";
import { ScrollView, Text, TextInput, View } from "react-native";
import { previewPlanningContextRpc, type BotThreadSummaryDto } from "../shared/studio";
import { useStudioCopy } from "./language";
import { Action } from "./ui/primitives";
import { type Palette, ui } from "./ui/tokens";

export type Repo = { id: string; repoSlug: string; defaultBranch: string; localPath: string };
export type Send = (threadId: string, text: string, contextId?: string) => Promise<boolean>;

export function ChatComposer({
  thread,
  repos,
  colors,
  onSend,
}: {
  thread: BotThreadSummaryDto;
  repos?: readonly Repo[];
  colors: Palette;
  onSend: Send;
}) {
  const c = useStudioCopy();
  const size = usePaneSize();
  const preview = useRpc(previewPlanningContextRpc);
  const [body, setBody] = useState("");
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState(repos?.[0]?.id);
  const selectedRepo = repos?.find((item) => item.id === selectedId) ?? repos?.[0];
  const bindingId = selectedRepo?.id;
  // Rebinding the primary repository reuses its id. Never display or send the old snapshot.
  const bindingKey =
    selectedRepo && JSON.stringify([selectedRepo.id, selectedRepo.localPath, selectedRepo.defaultBranch]);
  const [files, setFiles] = useState("");
  const [ci, setCi] = useState(false);
  const [snapshot, setSnapshot] = useState<{ key: string; id: string; text: string }>();
  const context = snapshot?.key === bindingKey ? snapshot : undefined;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const running = thread.turnStatus === "running";
  const paths = files
    .split(/\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const row = {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    justifyContent: "space-between" as const,
    flexWrap: "wrap" as const,
    gap: ui.sm,
  };
  const text = { fontSize: size.body, color: colors.foreground };
  const muted = { fontSize: size.caption, color: colors.foregroundMuted };
  const reset = () => {
    setSnapshot(undefined);
    setError("");
  };

  async function load() {
    if (lock.current || !thread.projectId || !bindingId || !bindingKey) return;
    lock.current = true;
    setBusy(true);
    reset();
    try {
      const result = await preview({
        spaceId: thread.spaceId,
        projectId: thread.projectId,
        threadId: thread.threadId,
        bindingId,
        files: paths,
        includeCi: ci,
      });
      setSnapshot({ key: bindingKey, ...result });
    } catch (e) {
      setError(c.error(e));
    } finally {
      setBusy(false);
      lock.current = false;
    }
  }

  const disabled = running || busy || !body.trim() || (open && !context);
  async function send() {
    if (disabled || lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      if (await onSend(thread.threadId, body.trim(), context?.id)) {
        setBody("");
        setOpen(false);
        setFiles("");
        setCi(false);
      }
      reset();
    } finally {
      setBusy(false);
      lock.current = false;
    }
  }

  return (
    <View
      style={{
        borderRadius: ui.large,
        backgroundColor: colors.surface2,
        padding: ui.sm,
        gap: ui.sm,
      }}
    >
      {open ? (
        <View style={{ gap: ui.sm, padding: ui.sm }}>
          <Text style={muted}>
            {c.zh
              ? "仅查看本地默认分支已提交的内容。发送前请核对资料，避免包含敏感信息。"
              : "Committed files on the local default branch only. Check for sensitive information before sending."}
          </Text>
          <View style={row}>
            {repos?.map((repo) => (
              <Action
                key={repo.id}
                colors={colors}
                disabled={busy}
                label={repo.repoSlug + " · " + repo.defaultBranch}
                icon={bindingId === repo.id ? "CircleCheck" : "GitBranch"}
                selected={bindingId === repo.id}
                onPress={() => {
                  reset();
                  setSelectedId(repo.id);
                }}
              />
            ))}
          </View>
          <TextInput
            multiline
            editable={!busy}
            value={files}
            onChangeText={(value) => {
              reset();
              setFiles(value);
            }}
            placeholder={
              c.zh
                ? "相对路径，每行一个，最多 5 个。留空读取说明和构建配置。"
                : "Up to 5 relative paths, one per line. Blank for README and build files."
            }
            placeholderTextColor={colors.foregroundMuted}
            style={[text, { minHeight: ui.target }]}
          />
          <View style={row}>
            <Action
              colors={colors}
              selected={ci}
              disabled={busy}
              onPress={() => {
                reset();
                setCi(!ci);
              }}
              icon={ci ? "SquareCheck" : "Square"}
              label={c.zh ? "同时查询 GitHub 检查结果" : "Include GitHub checks"}
            />
            <Action
              colors={colors}
              disabled={!bindingId || busy || paths.length > 5}
              onPress={() => void load()}
              label={busy ? (c.zh ? "处理中…" : "Working…") : c.zh ? "预览资料" : "Preview"}
            />
          </View>
          {paths.length > 5 ? (
            <Text style={muted}>{c.zh ? "最多选择 5 个文件" : "Choose up to 5 files."}</Text>
          ) : null}
          {error ? (
            <Text style={text} accessibilityRole="alert">
              {error}
            </Text>
          ) : null}
          {context ? (
            <ScrollView nestedScrollEnabled style={{ maxHeight: 240 }}>
              <Text selectable style={text}>
                {context.text}
              </Text>
            </ScrollView>
          ) : null}
        </View>
      ) : null}
      <TextInput
        multiline
        editable={!busy}
        value={body}
        onChangeText={setBody}
        placeholder={
          running ? c.thinking : c.zh ? "发消息给 " + thread.botName + "…" : "Message " + thread.botName + "…"
        }
        placeholderTextColor={colors.foregroundMuted}
        style={[text, { minHeight: ui.target, maxHeight: 168, padding: ui.sm, textAlignVertical: "top" }]}
      />
      <View style={row}>
        {(open || !!repos?.length) && thread.projectId ? (
          <Action
            colors={colors}
            disabled={busy}
            icon={open ? "X" : "Paperclip"}
            label={open ? (c.zh ? "移除资料" : "Remove context") : c.zh ? "仓库资料" : "Repository"}
            onPress={() => {
              reset();
              setOpen(!open);
            }}
          />
        ) : (
          <View />
        )}
        <Action
          colors={colors}
          primary
          icon={running ? "Clock" : "ArrowUp"}
          disabled={disabled}
          onPress={() => void send()}
          label={running ? c.thinkingBtn : context ? (c.zh ? "附资料发送" : "Send with context") : c.send}
        />
      </View>
    </View>
  );
}
