import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../shared/hash";
import { StudioDatabase } from "../db/client";
import { listDraftProposals } from "../projects/docs-sync";
import { createProject } from "../projects/service";
import { SafePluginUpdater } from "../runtime/updater";
import { createSpace, setSpacePaused } from "../spaces/service";
import {
  adoptDesignAssetIntoProject,
  createDesignAsset,
  revertDesignAdoption,
  runReadOnlyInsightAnalysis,
} from "./design-and-insights";
import {
  AcpProviderRegistry,
  evaluateModelFingerprint,
  recordTokenUsage,
  summarizeTokenLedger,
} from "./models-and-ledger";
import {
  assignTodo,
  computeThreadTitle,
  confirmTodoDelete,
  createTodo,
  listPromptBookmarks,
  listScopedTodos,
  requestTodoDeleteConfirmation,
  savePromptBookmark,
  SidebarPendingTracker,
  upsertSessionOutline,
} from "./personal-tools";

describe("M5: Full 32-feature parity tools, spaceScope isolation, decoupled assist, and safe updater", () => {
  it("enforces Todo spaceScope isolation, paused-space write blocking, no implicit execution on assign, and expired delete token rejection (#10)", () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      createSpace(studioDb, { id: "space-1", slug: "space-1", name: "Space 1", isolationMode: "logical", defaultProfile: "solo_autonomous" });
      createSpace(studioDb, { id: "space-2", slug: "space-2", name: "Space 2", isolationMode: "logical", defaultProfile: "solo_autonomous" });
      createTodo(studioDb, { id: "t-s1", spaceScope: "space-1", title: "Space 1 Private Todo" });
      createTodo(studioDb, { id: "t-s2", spaceScope: "space-2", title: "Space 2 Private Todo" });

      // Pausing space-1 blocks space-1 Todo writes while space-2 and global_personal remain operational.
      setSpacePaused(studioDb, { spaceId: "space-1", paused: true });
      expect(() =>
        createTodo(studioDb, { id: "t-blocked", spaceScope: "space-1", title: "Blocked" }),
      ).toThrow("SPACE_PAUSED");
      createTodo(studioDb, { id: "t-global", spaceScope: "global_personal", title: "Personal Todo" });
      setSpacePaused(studioDb, { spaceId: "space-1", paused: false });

      // Cross-space isolation on universal tools.
      expect(listScopedTodos(studioDb, "space-1").map((t) => t.id)).toEqual(["t-s1"]);
      expect(listScopedTodos(studioDb, "space-2").map((t) => t.id)).toEqual(["t-s2"]);

      // Assigning never implicitly starts execution.
      expect(assignTodo(studioDb, { spaceScope: "space-1", todoId: "t-s1", assigneeBotId: "bot-1" })).toEqual({
        updated: true,
        executionStarted: false,
      });

      // Expired delete token is rejected; valid token succeeds.
      const expired = requestTodoDeleteConfirmation(studioDb, {
        spaceScope: "space-1",
        todoId: "t-s1",
        expiresAtIso: "2027-01-01T10:00:00.000Z",
      });
      expect(
        confirmTodoDelete(studioDb, {
          spaceScope: "space-1",
          todoId: "t-s1",
          token: expired.token,
          nowIso: "2027-01-01T10:05:00.000Z",
        }),
      ).toEqual({ deleted: false, reason: "DELETE_TOKEN_EXPIRED" });

      const valid = requestTodoDeleteConfirmation(studioDb, {
        spaceScope: "space-1",
        todoId: "t-s1",
        expiresAtIso: "2027-01-01T11:00:00.000Z",
      });
      expect(
        confirmTodoDelete(studioDb, {
          spaceScope: "space-1",
          todoId: "t-s1",
          token: valid.token,
          nowIso: "2027-01-01T10:30:00.000Z",
        }),
      ).toEqual({ deleted: true, reason: "DELETED" });
    } finally {
      studioDb.close();
    }
  });

  it("decouples Outline from Next Prompt, protects user titles, orders bookmarks, and keeps sidebar read vs approval distinct (#01/#02/#22/#23/#24)", () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      createSpace(studioDb, { id: "space-1", slug: "space-1", name: "Space 1", isolationMode: "logical", defaultProfile: "solo_autonomous" });
      savePromptBookmark(studioDb, { id: "bm-2", spaceScope: "global_personal", label: "Second", promptText: "B", sortOrder: 2 });
      savePromptBookmark(studioDb, { id: "bm-1", spaceScope: "global_personal", label: "First", promptText: "A", sortOrder: 1 });
      expect(listPromptBookmarks(studioDb, "global_personal").map((b) => b.id)).toEqual(["bm-1", "bm-2"]);

      // Turning off Next Prompt still allows Outline writes.
      const outlineRes = upsertSessionOutline(studioDb, {
        id: "out-1",
        spaceScope: "space-1",
        threadId: "th-1",
        chapters: ["Intro", "Design"],
        notes: ["Decoupled"],
        assistSettings: { nextPromptEnabled: false, autoTitleEnabled: true, outlineEnabled: true },
      });
      expect(outlineRes.saved).toBe(true);

      // Auto-title never overwrites user-set title.
      expect(
        computeThreadTitle({ userSetTitle: "My Custom Title", generatedTitle: "Auto Title", autoTitleEnabled: true }),
      ).toBe("My Custom Title");
      expect(
        computeThreadTitle({ userSetTitle: null, generatedTitle: "Auto Title", autoTitleEnabled: true }),
      ).toBe("Auto Title");

      // Reading thread A neither clears thread A's pending approval nor touches thread B.
      const tracker = new SidebarPendingTracker();
      tracker.markPendingApproval("th-a");
      tracker.markPendingApproval("th-b");
      tracker.markRead("th-a");
      expect(tracker.getState("th-a")).toEqual({ unread: false, pendingApproval: true });
      expect(tracker.getState("th-b")).toEqual({ unread: true, pendingApproval: true });
    } finally {
      studioDb.close();
    }
  });

  it("masks ACP secrets, deduplicates Token ledger on reconnect, and guards Fingerprint probes (#26/#27/#28)", async () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    try {
      createSpace(studioDb, { id: "space-1", slug: "space-1", name: "Space 1", isolationMode: "logical", defaultProfile: "solo_autonomous" });
      const registry = new AcpProviderRegistry();
      registry.register({ id: "acp-on", name: "Enabled ACP", command: "acp-cli", enabled: true, apiKeySecret: "synthetic-key" });
      registry.register({ id: "acp-off", name: "Disabled ACP", command: "acp-off", enabled: false });
      expect(registry.startEnabledProviders()).toEqual(["acp-on"]);
      expect(registry.isRunning("acp-off")).toBe(false);
      const sanitized = registry.listSanitizedConfigs();
      expect(JSON.stringify(sanitized)).not.toContain("synthetic-key");

      // Token ledger deduplicates repeated turnKey across reconnects.
      expect(
        recordTokenUsage(studioDb, {
          spaceScope: "space-1",
          provider: "antigravity",
          model: "gemini-4-neon",
          turnKey: "turn-1",
          inputTokens: 1000,
          outputTokens: 250,
          durationMs: 800,
        }),
      ).toEqual({ recorded: true, deduplicated: false });
      expect(
        recordTokenUsage(studioDb, {
          spaceScope: "space-1",
          provider: "antigravity",
          model: "gemini-4-neon",
          turnKey: "turn-1",
          inputTokens: 1000,
          outputTokens: 250,
          durationMs: 800,
        }),
      ).toEqual({ recorded: false, deduplicated: true });
      expect(summarizeTokenLedger(studioDb, "space-1")).toEqual({
        totalInputTokens: 1000,
        totalOutputTokens: 250,
        turnCount: 1,
      });

      // Fingerprint disabled -> never calls probe; unknown baseline -> never misreported as drifted.
      let probeCalls = 0;
      const disabledFp = await evaluateModelFingerprint(studioDb, {
        provider: "codex",
        model: "gpt-6.3-astra",
        probeEnabled: false,
        baselineSignature: "sig-1",
        runProbe: async () => {
          probeCalls += 1;
          return "sig-2";
        },
      });
      expect(disabledFp).toEqual({ probed: false, status: "unknown" });
      expect(probeCalls).toBe(0);

      const unknownFp = await evaluateModelFingerprint(studioDb, {
        provider: "codex",
        model: "gpt-6.3-astra",
        probeEnabled: true,
        baselineSignature: null,
        runProbe: async () => "sig-observed",
      });
      expect(unknownFp).toEqual({ probed: true, status: "unknown" });
    } finally {
      studioDb.close();
    }
  });

  it("handles Design Learning adoption/revert, Read-Only Observatory isolation, and Safe Plugin Updater rollback (#29/#30/#32)", async () => {
    const studioDb = new StudioDatabase({ dbPath: ":memory:", hostId: "host-1" });
    const tempRoot = mkdtempSync(join(tmpdir(), "paseo-studio-obs-"));
    try {
      mkdirSync(join(tempRoot, "sub"), { recursive: true });
      createSpace(studioDb, {
        id: "space-1",
        slug: "space-1",
        name: "Design Space",
        isolationMode: "logical",
        defaultProfile: "solo_autonomous",
      });
      createProject(studioDb, { id: "proj-1", spaceId: "space-1", title: "UI Refresh" });

      createDesignAsset(studioDb, {
        id: "asset-1",
        spaceScope: "space-1",
        title: "Compact Layout Tokens",
        kind: "rule",
        rules: ["Use 12px padding when layout.compact is true"],
      });

      // Unadopted asset is NOT in project proposals yet.
      expect(listDraftProposals(studioDb, { spaceId: "space-1", projectId: "proj-1" })).toHaveLength(0);

      // Adoption injects a pending draft proposal (never self-freezes).
      const adopted = adoptDesignAssetIntoProject(studioDb, {
        spaceId: "space-1",
        projectId: "proj-1",
        assetId: "asset-1",
      });
      expect(adopted.proposalId).toBeTruthy();
      expect(listDraftProposals(studioDb, { spaceId: "space-1", projectId: "proj-1" })[0]?.status).toBe(
        "pending",
      );

      // Reverting rejects proposal while keeping raw asset intact.
      const reverted = revertDesignAdoption(studioDb, { spaceId: "space-1", assetId: "asset-1" });
      expect(reverted).toEqual({ reverted: true, rawAssetPreserved: true });
      expect(listDraftProposals(studioDb, { spaceId: "space-1", projectId: "proj-1" })[0]?.status).toBe(
        "rejected",
      );

      // Read-only Observatory analysis rejects path escape and isolates failures.
      const escaped = await runReadOnlyInsightAnalysis(studioDb, {
        spaceScope: "space-1",
        authorizedRoot: tempRoot,
        targetRelativeDir: "../../etc",
        analyzeReadOnly: () => "should not run",
      });
      expect(escaped.status).toBe("failed");

      const okAnalysis = await runReadOnlyInsightAnalysis(studioDb, {
        spaceScope: "space-1",
        authorizedRoot: tempRoot,
        targetRelativeDir: "sub",
        analyzeReadOnly: () => "Read-only summary complete",
      });
      expect(okAnalysis.status).toBe("completed");

      // Safe Plugin Updater rejects bad checksum and auto-rolls back on failed health check.
      const updater = new SafePluginUpdater({ version: "0.1.0", commitSha: "aaa111" });
      const badChecksum = updater.applyUpdate({
        version: "0.2.0",
        commitSha: "bbb222",
        bundleContent: "release-v2",
        expectedSha256: "wrong-hash",
      });
      expect(badChecksum).toEqual({ updated: false, rolledBack: false, reason: "CHECKSUM_MISMATCH" });

      const failedHealth = updater.applyUpdate(
        {
          version: "0.2.0",
          commitSha: "bbb222",
          bundleContent: "release-v2",
          expectedSha256: sha256Hex("release-v2"),
        },
        { healthCheck: () => false },
      );
      expect(failedHealth).toEqual({
        updated: false,
        rolledBack: true,
        reason: "HEALTH_CHECK_FAILED_ROLLED_BACK",
      });
      expect(updater.getState().activeVersion).toBe("0.1.0");
    } finally {
      studioDb.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
