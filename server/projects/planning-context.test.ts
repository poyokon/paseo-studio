import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { expect, it } from "vitest";
import { StudioBotChatRuntime } from "../bots/chat-runtime";
import { createBotIdentity } from "../bots/identity";
import { StudioDatabase } from "../db/client";
import { createSpace, setSpacePaused } from "../spaces/service";
import { ciSummary } from "./planning-context";
import { createProject } from "./service";

it("pins planning evidence to committed files and the selected project, bot and turn", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "studio-plan-")));
  const db = new StudioDatabase({ dbPath: ":memory:", hostId: "test" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  try {
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "README.md"), "committed project notes");
    writeFileSync(join(dir, "notes.py"), "password = 'excluded'");
    writeFileSync(join(dir, ".env"), "excluded");
    writeFileSync(join(dir, "long.ts"), "a".repeat(5000));
    symlinkSync(".env", join(dir, "link.ts"));
    git("add", ".");
    git(
      "-c",
      "user.name=Studio",
      "-c",
      "user.email=studio@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "fixture",
    );
    writeFileSync(join(dir, "README.md"), "uncommitted project notes");
    const spaceId = "space-one";
    const projectId = "project";
    createSpace(db, {
      id: spaceId,
      slug: spaceId,
      name: "One",
      isolationMode: "logical",
      defaultProfile: "solo_autonomous",
    });
    createProject(db, {
      id: projectId,
      spaceId,
      title: "Test",
      repoBindings: [{ id: "repo", repoSlug: "example", localPath: dir, deliveryAdapter: "direct_merge" }],
    });
    const bot = createBotIdentity(db, { id: "chief", spaceId, name: "Lead", roleTemplateId: "orchestrator" });
    let prompt = "";
    const chat = new StudioBotChatRuntime({
      studioDb: db,
      sessionsBaseDir: join(dir, "chat"),
      deps: {
        spawnChatAgent: async (input) => {
          prompt = input.prompt;
          return {
            agentId: "test",
            archive: async () => {},
            waitForFinish: async () => ({ status: "idle", lastMessage: "OK" }),
          };
        },
      },
    });
    const { threadId } = chat.createThread({ spaceId, projectId, botId: bot.id, title: "Plan" });
    const req = { spaceId, projectId, threadId, bindingId: "repo", includeCi: false, files: [] };
    for (const path of ["../README.md", ".env", "link.ts"]) {
      await expect(chat.planning.preview(db, { ...req, files: [path] })).rejects.toThrow("FILE_UNAVAILABLE");
    }
    await expect(chat.planning.preview(db, { ...req, projectId: "different" })).rejects.toThrow(
      "SCOPE_DENIED",
    );
    await expect(chat.planning.preview(db, { ...req, includeCi: true })).rejects.toThrow("CI_UNAVAILABLE");
    const preview = await chat.planning.preview(db, { ...req, files: ["README.md", "notes.py", "long.ts"] });
    expect(preview.text).toContain(git("rev-parse", "HEAD"));
    expect(preview.text).toContain("committed project notes");
    expect(preview.text).toContain("[truncated]");
    expect(preview.text).not.toMatch(/excluded|uncommitted|\.env|link.ts/);
    expect(() => chat.planning.consume(db, preview.id, spaceId, projectId, "wrong")).toThrow("EXPIRED");
    const input = { spaceId, threadId, senderId: "operator", body: "read", contextId: preview.id };
    await chat.sendMessage({} as PaseoApi, input);
    await chat.waitForThreadIdle(spaceId, threadId);
    expect(prompt).toContain(JSON.stringify(preview.text));
    expect(JSON.stringify(chat.readThreadState(req))).not.toContain("committed project notes");
    await expect(chat.sendMessage({} as PaseoApi, input)).rejects.toThrow("EXPIRED");
    setSpacePaused(db, { spaceId, paused: true });
    await expect(chat.planning.preview(db, req)).rejects.toThrow(/PAUSED/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("reports only matching latest push runs and failed steps without including log payloads", async () => {
  const run = {
    name: "Build",
    id: 7,
    workflow_id: 3,
    head_sha: "abc",
    conclusion: "failure",
    status: "completed",
  };
  const output = await ciSummary("git@github.com:example/project.git", "abc", async (path) => {
    if (path === "repos/example/project/actions/runs/7/jobs?per_page=100") {
      return {
        jobs: [
          {
            name: "Web",
            conclusion: "failure",
            steps: [
              { name: "Test", conclusion: "failure", log: "raw data" },
              { name: "Package", conclusion: "success" },
            ],
          },
        ],
      };
    }
    expect(path).toContain("head_sha=abc&event=push");
    return {
      workflow_runs: [run, { ...run, id: 9, head_sha: "def", name: "wrong" }, { ...run, id: 4, name: "old" }],
    };
  });
  expect(output).toContain("FAILED Web: Test");
  expect(output).not.toMatch(/raw data|wrong|old|Package/);
  await expect(ciSummary("https://example.invalid/demo/repo", "abc")).rejects.toThrow("CI_ORIGIN");
});
