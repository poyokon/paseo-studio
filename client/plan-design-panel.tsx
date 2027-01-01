import { useRpc } from "@getpaseo/plugin/client";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import {
  readDraftProposalRpc,
  readPlanDocumentRpc,
  type BotSummary,
  type BotThreadSummaryDto,
} from "../shared/studio";
import { useStudioCopy } from "./language";
import { Action, PaneHeading } from "./ui/primitives";
import { ThreadList, SectionTitle } from "./thread-list";
import { Workspace } from "./ui/shell";
import { type Palette, ui } from "./ui/tokens";

export interface PlanDesignDocSummary {
  id: string;
  kind: string;
  version: number;
  status: string;
  contentPreview: string;
}

export interface PlanDesignProposalSummary {
  id: string;
  docKind: string;
  source: string;
  sourceRef: string;
  proposedContentPreview: string;
  status: string;
}

export interface PlanDesignPanelProps {
  executionBaselineRevisionId: string | null;
  documents: readonly PlanDesignDocSummary[];
  draftProposals: readonly PlanDesignProposalSummary[];
  onReviewProposal: (id: string, decision: "accept" | "reject", hash: string) => Promise<boolean>;
  chat?: ReactNode;
  controls: ReactNode;
  compact: boolean;
  colors: Palette;
  paused: boolean;
  spaceId: string;
  projectId: string;
  bots: readonly BotSummary[];
  threads: readonly BotThreadSummaryDto[];
  selectedThreadId: string | null;
  onSelectThread: (id: string) => void;
}

function Reader({
  scope,
  proposal,
  doc,
  retry,
}: {
  retry: () => void;
  scope: PlanDesignPanelProps;
  proposal?: PlanDesignProposalSummary;
  doc?: PlanDesignDocSummary;
}) {
  const c = useStudioCopy();
  const { colors, spaceId, projectId, paused } = scope;
  const fetchProposal = useRpc(readDraftProposalRpc);
  const fetchDoc = useRpc(readPlanDocumentRpc);
  const [result, setResult] = useState<
    | { zh: boolean; detail: { content: string; hash: string }; error?: never }
    | { zh: boolean; error: string; detail?: never }
  >();
  const detail = result?.zh === c.zh ? result.detail : undefined;
  const error = result?.zh === c.zh ? result.error : undefined;
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const propsSource =
    scope.threads.find((t) => "bot-thread:" + t.threadId === proposal?.sourceRef)?.title ??
    proposal?.sourceRef;
  const proposalId = proposal?.id;
  const docId = doc?.id;
  const version = doc?.version;
  useEffect(() => {
    let live = true;
    const request = proposalId
      ? fetchProposal({ spaceId, projectId, proposalId })
      : fetchDoc({ spaceId, projectId, docId: docId!, version: version! });
    void request
      .then((data) => {
        if (live) setResult({ zh: c.zh, detail: data });
      })
      .catch((e: unknown) => {
        if (live) setResult({ zh: c.zh, error: c.error(e) });
      });
    return () => {
      live = false;
    };
  }, [spaceId, projectId, proposalId, docId, version, fetchDoc, fetchProposal, c]);

  async function decide(decision: "accept" | "reject") {
    if (paused || !detail || !proposal || lock.current) return;
    lock.current = true;
    setBusy(true);
    if (!(await scope.onReviewProposal(proposal.id, decision, detail.hash))) {
      setResult({
        zh: c.zh,
        error: c.zh ? "处理未成功，请重新读取全文。" : "Review failed. Reload the full text.",
      });
      setBusy(false);
      lock.current = false;
    }
  }
  return (
    <View style={{ padding: ui.lg, gap: ui.md }}>
      {proposal ? (
        <Text selectable style={{ fontSize: 12, color: colors.foregroundMuted }}>
          {c.source} · {c.label(proposal.source)} / {propsSource}
        </Text>
      ) : null}
      {error ? (
        <View>
          <Text accessibilityRole="alert" style={{ color: colors.foreground }}>
            {error}
          </Text>
          <Action label={c.zh ? "重新读取" : "Retry"} colors={colors} onPress={retry} />
        </View>
      ) : !detail ? (
        <Text style={{ color: colors.foregroundMuted }}>{c.zh ? "正在读取全文…" : "Loading…"}</Text>
      ) : (
        <ScrollView nestedScrollEnabled style={{ maxHeight: scope.compact ? 316 : 520 }}>
          <Text
            selectable
            style={{ fontSize: 14, lineHeight: 24, color: colors.foreground, maxWidth: ui.reading }}
          >
            {detail.content}
          </Text>
        </ScrollView>
      )}
      {proposal && detail ? (
        paused ? (
          <Text style={{ color: colors.foregroundMuted }}>{c.pausedReadOnly}</Text>
        ) : (
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              flexWrap: "wrap",
              borderTopWidth: ui.stroke,
              borderColor: colors.border,
              paddingTop: ui.md,
              gap: ui.lg,
            }}
          >
            <Action colors={colors} label={c.reject} disabled={busy} onPress={() => void decide("reject")} />
            <Action
              primary
              colors={colors}
              label={c.zh ? "采纳为草稿" : "Accept as draft"}
              disabled={busy}
              onPress={() => void decide("accept")}
            />
          </View>
        )
      ) : null}
    </View>
  );
}

export function PlanDesignPanel(props: PlanDesignPanelProps) {
  const c = useStudioCopy();
  const { colors, documents, threads, selectedThreadId, controls, chat, paused } = props;
  const [attempt, setAttempt] = useState(0);
  const [selection, select] = useState("chat");
  const pending = props.draftProposals.filter((p) => p.status === "pending");
  const proposal = pending.find((p) => "proposal:" + p.id === selection);
  const doc = documents.find((d) => "doc:" + d.id === selection);
  const settings = selection === "controls";
  const isChat = !proposal && !doc && !settings;
  const title = proposal
    ? c.label(proposal.docKind)
    : doc
      ? c.label(doc.kind)
      : settings
        ? c.planControls
        : c.discussion;
  const detail = proposal
    ? c.label(proposal.status)
    : doc
      ? "v" + doc.version + " · " + c.label(doc.status)
      : undefined;
  if (!props.projectId)
    return (
      <View>
        <Text style={{ color: colors.foregroundMuted, marginBottom: ui.md }}>{c.roomHelp}</Text>
        {controls}
      </View>
    );
  const nav = (stacked: boolean) => (
    <ThreadList
      colors={colors}
      bots={props.bots}
      threads={threads}
      compact={stacked}
      selectedId={isChat ? selectedThreadId : null}
      onSelect={(id) => {
        props.onSelectThread(id);
        select("chat");
      }}
      onShowChat={() => select("chat")}
      paused={paused}
    >
      {(close) => (
        <>
          <SectionTitle colors={colors} icon="ClipboardCheck" title={c.proposals} count={pending.length} />
          {pending.map((p) => (
            <Action
              key={p.id}
              colors={colors}
              icon="FilePenLine"
              dense={!stacked}
              label={c.label(p.docKind)}
              trailing={c.label(p.source)}
              selected={proposal === p}
              onPress={() => {
                close();
                select("proposal:" + p.id);
              }}
            />
          ))}
          <SectionTitle colors={colors} icon="FolderOpen" title={c.documents} count={documents.length} />
          {documents.map((d) => (
            <Action
              key={d.id}
              colors={colors}
              icon="FileText"
              dense={!stacked}
              label={c.label(d.kind)}
              trailing={"v" + d.version}
              selected={doc === d}
              onPress={() => {
                close();
                select("doc:" + d.id);
              }}
            />
          ))}
          <View
            style={{
              marginTop: ui.md,
              borderTopWidth: ui.stroke,
              borderColor: colors.border,
              paddingTop: ui.sm,
            }}
          >
            <Action
              colors={colors}
              icon="Settings2"
              label={c.planControls}
              selected={settings}
              hint={c.baseline + " · " + (props.executionBaselineRevisionId ?? c.unfrozen)}
              onPress={() => {
                close();
                select("controls");
              }}
            />
          </View>
        </>
      )}
    </ThreadList>
  );
  return (
    <Workspace navigation={nav} colors={colors} compact={props.compact}>
      {!isChat ? (
        <PaneHeading
          colors={colors}
          icon={settings ? "Settings2" : proposal ? "ClipboardCheck" : "FileText"}
          title={title}
          detail={detail}
        />
      ) : null}
      <View style={{ display: isChat ? "flex" : "none", flexGrow: 1 }}>{chat}</View>
      {settings ? (
        paused ? (
          <Text style={{ color: colors.foregroundMuted, padding: ui.lg }}>{c.pausedReadOnly}</Text>
        ) : (
          controls
        )
      ) : null}
      {proposal || doc ? (
        <Reader
          key={JSON.stringify([selection, doc?.version, attempt])}
          retry={() => setAttempt((n) => n + 1)}
          scope={props}
          proposal={proposal}
          doc={doc}
        />
      ) : null}
    </Workspace>
  );
}
