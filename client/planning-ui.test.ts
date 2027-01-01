import { WorkerConversation } from "./worker-conversation";
import { act, createElement as h, type ReactElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BotChatPanel } from "./bot-chat-panel";
import { ChatComposer, type Repo } from "./chat-composer";
import { PlanDesignPanel } from "./plan-design-panel";
import { TaskCard, TaskInspector, conversationItems } from "./task-inspector";
import { ThreadList } from "./thread-list";
import { Action } from "./ui/primitives";
import type { BotThreadSummaryDto, ThreadTask } from "../shared/studio";

const host = vi.hoisted(() => ({ locale: "zh", read: vi.fn(), preview: vi.fn() }));
vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: (value: unknown) => value,
  useTranslation: () => ({ locale: host.locale }),
  useRpc: (rpc: { name: string }) => (rpc.name === "studio.chat.preview_context" ? host.preview : host.read),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon" }));
vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  TextInput: "TextInput",
  ScrollView: "ScrollView",
}));

const thread: BotThreadSummaryDto = {
  threadId: "thread",
  spaceId: "space",
  projectId: "project",
  botId: "lead",
  botName: "Lead",
  title: "Notes",
  status: "active",
  turnStatus: "idle",
  messageCount: 3,
  updatedAt: "",
  lastError: null,
  paseoAgentId: null,
};
const colors = {
  surface0: "base",
  surface1: "pane",
  surface2: "selected",
  border: "border",
  foreground: "ink",
  foregroundMuted: "muted",
  accent: "accent",
  accentForeground: "contrast",
};
let tree: ReactTestRenderer;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IS_REACT_NATIVE_TEST_ENVIRONMENT", true);
  host.locale = "zh";
  host.read.mockReset();
  host.preview.mockReset();
});
afterEach(() => {
  act(() => tree?.unmount());
  vi.unstubAllGlobals();
});
async function render(element: ReactElement) {
  await act(async () => {
    tree = create(element);
  });
}
function action(label: string) {
  const node = tree.root.findAllByType(Action).find((a) => a.props.label === label);
  if (!node) throw Error("Missing action: " + label);
  return node.props;
}
const first = { id: "repo", repoSlug: "notes", localPath: "notes", defaultBranch: "main" };
const second = { ...first, id: "api", repoSlug: "server" };
const composer = (repos: Repo[]) => h(ChatComposer, { thread, repos, colors, onSend: vi.fn() });

it("selects a first binding added without remounting and keeps an explicit choice on reorder", async () => {
  host.preview.mockResolvedValue({ id: "snapshot", text: "notes" });
  await render(composer([]));
  await act(async () => tree.update(composer([first])));
  act(() => action("仓库资料").onPress());
  expect(action("notes · main").selected).toBe(true);
  await act(async () => action("预览资料").onPress());
  expect(host.preview).toHaveBeenCalledWith(expect.objectContaining({ bindingId: first.id }));
  await act(async () => tree.update(composer([second, first])));
  act(() => action("server · main").onPress());
  await act(async () => tree.update(composer([first, second])));
  expect(action("server · main").selected).toBe(true);
  await act(async () => tree.update(composer([])));
  expect(action("预览资料").disabled).toBe(true);
});

it("does not attach a previous repository's preview after replacing the binding", async () => {
  host.preview.mockResolvedValue({ id: "snapshot", text: "old contents" });
  await render(composer([first]));
  act(() => action("仓库资料").onPress());
  await act(async () => action("预览资料").onPress());
  expect(tree.root.findAllByProps({ children: "old contents" })).toHaveLength(1);
  await act(async () => tree.update(composer([{ ...second, id: first.id, localPath: "another-repo" }])));
  expect(tree.root.findAllByProps({ children: "old contents" })).toHaveLength(0);
  expect(action("server · main").selected).toBe(true);
});

it("replaces an earlier read error on language change and only offers review for visible text", async () => {
  const panel = () =>
    h(PlanDesignPanel, {
      bots: [],
      colors,
      compact: false,
      paused: false,
      spaceId: "space",
      projectId: "project",
      threads: [thread],
      selectedThreadId: thread.threadId,
      onSelectThread: vi.fn(),
      controls: null,
      onReviewProposal: vi.fn(),
      executionBaselineRevisionId: null,
      documents: [],
      draftProposals: [
        {
          id: "draft",
          docKind: "overview",
          source: "bot",
          sourceRef: "bot-thread:thread",
          status: "pending",
          proposedContentPreview: "Preview",
        },
      ],
    });
  host.read
    .mockRejectedValueOnce(new Error("DRAFT_PROPOSAL_NOT_FOUND"))
    .mockResolvedValueOnce({ content: "Full draft", hash: "v1" })
    .mockRejectedValueOnce(new Error("PLAN_DOCUMENT_CHANGED"));
  await render(panel());
  const proposal = tree.root.findAllByType(Action).find((a) => a.props.label.includes("项目概览"));
  await act(async () => proposal!.props.onPress());
  expect(tree.root.findAllByProps({ accessibilityRole: "alert" })).toHaveLength(1);
  host.locale = "en";
  await act(async () => tree.update(panel()));
  expect(tree.root.findAllByProps({ accessibilityRole: "alert" })).toHaveLength(0);
  expect(tree.root.findAllByProps({ children: "Full draft" })).toHaveLength(1);
  expect(action("Accept as draft").disabled).toBe(false);
  host.locale = "zh";
  await act(async () => tree.update(panel()));
  expect(tree.root.findAllByProps({ accessibilityRole: "alert" })).toHaveLength(1);
  expect(tree.root.findAllByType(Action).some((a) => a.props.label === "采纳为草稿")).toBe(false);
});

it("distinguishes system notices from right-aligned human messages and bot replies", async () => {
  const senders = ["human", "system", "bot"] as const;
  await render(
    h(BotChatPanel, {
      title: "Chat",
      colors,
      threads: [thread],
      selectedThreadId: thread.threadId,
      activeThread: thread,
      bots: [
        {
          id: "lead",
          name: "Lead",
          kind: "orchestrator",
          roleTemplateId: "orchestrator",
          provider: "demo",
          model: "demo",
          thinkingOptionId: "high",
          hidden: false,
          spaceId: "space",
        },
      ],
      messages: senders.map((senderKind) => ({
        id: senderKind,
        senderId: senderKind,
        threadId: thread.threadId,
        senderKind,
        body: senderKind + " message",
        cardJson: null,
        createdAt: "",
      })),
      onSendMessage: vi.fn(),
      onSelectThread: vi.fn(),
      onCreateThread: vi.fn(),
    }),
  );
  const row = (name: string) => tree.root.findByProps({ children: name + " message" }).parent!;
  const style = (name: string) => Object.assign({}, ...[row(name).props.style].flat());
  expect(style("human").alignSelf).toBe("flex-end");
  expect(style("system").alignSelf).toBe("center");
  expect(style("bot").alignSelf).not.toBe("flex-end");
  expect(tree.root.findAllByProps({ children: "系统" })).toHaveLength(1);
});

it("keeps conversation titles separate from group headings and collapses the compact directory after selection", async () => {
  const select = vi.fn();
  await render(
    h(ThreadList, {
      colors,
      bots: [],
      threads: [thread, { ...thread, threadId: "import", title: "Import" }],
      compact: true,
      selectedId: thread.threadId,
      onSelect: select,
    }),
  );
  act(() => action("目录").onPress());
  expect(tree.root.findAllByProps({ accessibilityRole: "header", children: "Lead" })).toHaveLength(1);
  expect(action("Notes")).toMatchObject({ selected: true, icon: "MessageSquare", trailing: "3" });
  act(() => action("Import").onPress());
  expect(select).toHaveBeenCalledWith("import");
  expect(tree.root.findAllByType(Action).map((a) => a.props.label)).toEqual(["目录"]);
});

const task: ThreadTask = {
  id: "d1",
  threadId: thread.threadId,
  kind: "delegation",
  title: "Review notes",
  owner: "QA",
  stage: "completed",
  startedAt: "2027-01-01T00:00:01Z",
  updatedAt: "2027-01-01T00:00:02Z",
  steps: [{ stage: "completed", at: "2027-01-01T00:00:02Z" }],
  receipt: "Review complete",
  error: null,
  files: [],
  checks: [],
  branch: null,
  commit: null,
  previewUrl: null,
};
it("places cards by start time and retains unrelated or historical system notices", () => {
  const notice = {
    id: "legacy",
    senderKind: "system" as const,
    senderId: "qa",
    threadId: thread.threadId,
    body: "Existing receipt",
    cardJson: null,
    createdAt: "2027-01-01T00:00:00Z",
  };
  const feed = conversationItems(
    [
      notice,
      { ...notice, id: "receipt_d1", createdAt: task.updatedAt },
      { ...notice, id: "later", createdAt: task.updatedAt },
    ],
    [task],
  );
  expect(feed.map((item) => ("task" in item ? item.task.id : item.message.id))).toEqual([
    "legacy",
    "d1",
    "later",
  ]);
});
it("only opens current thread tasks and keeps progress visible when the selected task fails", async () => {
  const renderPanel = (v: ThreadTask) =>
    h(BotChatPanel, {
      title: "Notes",
      colors,
      compact: true,
      threads: [thread],
      selectedThreadId: thread.threadId,
      activeThread: thread,
      bots: [
        {
          id: "lead",
          name: "Lead",
          kind: "orchestrator",
          roleTemplateId: "orchestrator",
          provider: "demo",
          model: "demo",
          thinkingOptionId: "high",
          hidden: false,
          spaceId: "space",
        },
      ],
      messages: [],
      tasks: [v, { ...task, id: "hidden", threadId: "sibling" }],
      onSendMessage: vi.fn(),
      onSelectThread: vi.fn(),
      onCreateThread: vi.fn(),
    });
  await render(renderPanel(task));
  expect(tree.root.findAllByType(TaskCard)).toHaveLength(1);
  expect(tree.root.findAllByType(TaskInspector)).toHaveLength(0);
  act(() => tree.root.findByType(TaskCard).props.onSelect());
  expect(tree.root.findByType(TaskInspector).props.selected.id).toBe("d1");
  expect(tree.root.findAllByProps({ children: "Review complete" })).toHaveLength(1);
  await act(async () =>
    tree.update(renderPanel({ ...task, receipt: null, error: "RUN_FAILED", stage: "failed" })),
  );
  expect(tree.root.findAllByProps({ children: "Review complete" })).toHaveLength(0);
  expect(tree.root.findByType(TaskInspector).props.selected.stage).toBe("failed");
  act(() => tree.root.findByType(TaskInspector).props.onClose());
  expect(tree.root.findAllByType(TaskInspector)).toHaveLength(0);
});

it("folds even a single tool, keeps replies in order and isolates disclosures across groups and workers", async () => {
  const at = task.startedAt;
  const log = {
    entries: [
      { kind: "assistant", text: "Before", at },
      { kind: "tool", text: "shell", status: "completed", at },
      { kind: "tool", text: "apply_patch", status: "failed", at },
      { kind: "assistant", text: "Between", at },
      { kind: "tool", text: "read_file", status: "running", at },
      { kind: "assistant", text: "After", at },
    ],
  };
  host.read.mockResolvedValue(log);
  const worker = (id: string) =>
    h(WorkerConversation, {
      key: id,
      task: { ...task, id },
      spaceId: "space",
      colors,
      onDetail: vi.fn(),
      onBack: vi.fn(),
    });
  await render(worker("one"));
  const shown = (children: string) => tree.root.findAllByProps({ children }).length;
  const commandGroup = "1 条命令 · 1 次补丁操作 · 1 项失败";
  const readGroup = "1 次工具调用 · 1 项运行中";
  expect(
    tree.root
      .findAllByType(Action)
      .filter((a) => a.props.expanded === false)
      .map((a) => a.props.label),
  ).toEqual([commandGroup, readGroup]);
  for (const name of ["shell", "apply_patch", "read_file"]) expect(shown(name)).toBe(0);
  for (const text of ["Before", "Between", "After"]) expect(shown(text)).toBe(1);
  act(() => action(commandGroup).onPress());
  expect(action(commandGroup).expanded).toBe(true);
  expect(shown("shell")).toBe(1);
  expect(shown("apply_patch")).toBe(1);
  expect(shown("read_file")).toBe(0);
  act(() => action(readGroup).onPress());
  act(() => action(commandGroup).onPress());
  expect(shown("read_file")).toBe(1);
  expect(shown("shell")).toBe(0);
  await act(async () => tree.update(worker("two")));
  expect(shown("read_file")).toBe(0);
  host.locale = "en";
  await act(async () => tree.update(worker("two")));
  expect(action("1 command · 1 patch operation · 1 failed").expanded).toBe(false);
});

it("updates a folded group on refresh without hiding failures or resetting a user's expansion", async () => {
  vi.useFakeTimers();
  try {
    const call = { kind: "tool", text: "shell", at: task.startedAt };
    host.read.mockResolvedValueOnce({ entries: [{ ...call, status: "running" }] }).mockResolvedValue({
      entries: [
        { ...call, status: "completed" },
        { ...call, status: "canceled" },
      ],
    });
    await render(
      h(WorkerConversation, {
        task: { ...task, stage: "running" },
        spaceId: "space",
        colors,
        onBack: vi.fn(),
        onDetail: vi.fn(),
      }),
    );
    act(() => action("1 条命令 · 1 项运行中").onPress());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(action("2 条命令 · 1 项已取消").expanded).toBe(true);
    expect(tree.root.findAllByProps({ children: "shell" })).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});
