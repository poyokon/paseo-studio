import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { readStudioStatus, submitStudioJob } from "./shared/studio";
import { StudioRuntime } from "./server/runtime/lifecycle";

export default function contribute(server: PluginServerContext) {
  const runtime = new StudioRuntime({
    dbPath: join(server.dataDir, "studio.db"),
    hostId: server.host.id,
  });

  server.handle(readStudioStatus, () => runtime.readStatus());
  server.handle(submitStudioJob, (input) => runtime.submitJob(input));

  return () => {
    runtime.close();
  };
}
