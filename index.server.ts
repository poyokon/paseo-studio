import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createBotIdentity, listSpaceBots } from "./server/bots/identity";
import { StudioRuntime } from "./server/runtime/lifecycle";
import { createSpace, listAuthorizedSpaces } from "./server/spaces/service";
import {
  createSpaceBotRpc,
  createSpaceRpc,
  listSpaceBotsRpc,
  listSpacesRpc,
  readStudioStatus,
  submitStudioJob,
} from "./shared/studio";

export default function contribute(server: PluginServerContext) {
  const runtime = new StudioRuntime({
    dbPath: join(server.dataDir, "studio.db"),
    hostId: server.host.id,
  });

  server.handle(readStudioStatus, () => runtime.readStatus());
  server.handle(submitStudioJob, (input) => runtime.submitJob(input));

  server.handle(listSpacesRpc, () => ({
    spaces: listAuthorizedSpaces(runtime.studioDb).map((space) => ({
      id: space.id,
      slug: space.slug,
      name: space.name,
      authorityHostId: space.authorityHostId,
      isolationMode: space.isolationMode,
      defaultProfile: space.defaultProfile,
      paused: space.paused,
      faultCount: space.faultCount,
    })),
  }));

  server.handle(createSpaceRpc, (input) => {
    const space = createSpace(runtime.studioDb, input);
    return {
      id: space.id,
      slug: space.slug,
      name: space.name,
      authorityHostId: space.authorityHostId,
      isolationMode: space.isolationMode,
      defaultProfile: space.defaultProfile,
      paused: space.paused,
      faultCount: space.faultCount,
    };
  });

  server.handle(listSpaceBotsRpc, ({ spaceId, includeHidden }) => ({
    bots: listSpaceBots(runtime.studioDb, spaceId, { includeHidden }).map((bot) => ({
      id: bot.id,
      spaceId: bot.spaceId,
      name: bot.name,
      kind: bot.kind,
      roleTemplateId: bot.roleTemplateId,
      provider: bot.provider,
      model: bot.model,
      thinkingOptionId: bot.thinkingOptionId,
      hidden: bot.hidden,
    })),
  }));

  server.handle(createSpaceBotRpc, (input) => {
    const bot = createBotIdentity(runtime.studioDb, input);
    return {
      id: bot.id,
      spaceId: bot.spaceId,
      name: bot.name,
      kind: bot.kind,
      roleTemplateId: bot.roleTemplateId,
      provider: bot.provider,
      model: bot.model,
      thinkingOptionId: bot.thinkingOptionId,
      hidden: bot.hidden,
    };
  });

  return () => {
    runtime.close();
  };
}
