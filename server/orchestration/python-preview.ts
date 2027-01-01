import { once } from "node:events";
import { existsSync, readdirSync } from "node:fs";
import { createInterface } from "node:readline";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { resolvePathWithinRoot } from "../workspaces/selector";
import { candidateEnvironment } from "./repo-checks";

// The child binds its own port. Never probe a guessed port or accept an arbitrary URL.
const launch = `
import importlib, socket, sys
sys.path.insert(0, "src")
module = importlib.import_module(sys.argv[1])
if hasattr(module, "application"):
    from wsgiref.simple_server import make_server
    with make_server("127.0.0.1", 0, module.application) as server:
        print("PORT", server.server_port, flush=True)
        server.serve_forever()
else:
    import uvicorn
    server = uvicorn.Server(uvicorn.Config(module.app, host="127.0.0.1", access_log=False))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        print("PORT", sock.getsockname()[1], flush=True)
        server.run(sockets=[sock])
`;

function applicationModule(root: string): string {
  const src = resolvePathWithinRoot(root, "src");
  if (!existsSync(src)) throw new Error("PREVIEW_BACKEND_ENTRY_MISSING");
  const packages = readdirSync(src, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^[a-zA-Z_]\w*$/.test(entry.name))
    .map(entry => entry.name);
  const matches = ["", ...packages].filter(pkg =>
    existsSync(resolvePathWithinRoot(root, pkg ? "src/" + pkg + "/app.py" : "src/app.py")));
  if (matches.length !== 1) throw new Error("PREVIEW_BACKEND_ENTRY_MISSING_OR_AMBIGUOUS");
  return matches[0] ? matches[0] + ".app" : "app";
}

export async function launchBackend(root: string, interpreter: string, signal: AbortSignal) {
  const module = applicationModule(root);
  if (signal.aborted) throw new Error("PREVIEW_ABORTED");
  const child = spawnProcess(interpreter, ["-B", "-u", "-c", launch, module], {
    cwd: root, stdio: "pipe", shell: false, env: candidateEnvironment(),
  });
  child.stdin.end();
  child.stderr.resume();
  const closed = once(child, "close").catch(() => {});
  const lines = createInterface({ input: child.stdout });
  const stop = async () => {
    lines.close();
    if (child.pid) await terminateProcess(child);
    await closed;
  };
  try {
    const port = await new Promise<number>((resolve, reject) => {
      const fail = () => reject(new Error("PREVIEW_BACKEND_START_FAILED"));
      const timer = setTimeout(fail, 12_000);
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", fail);
      };
      signal.addEventListener("abort", fail, { once: true });
      lines.on("line", line => {
        const match = /^PORT (\d+)$/.exec(line);
        if (match) {
          cleanup();
          lines.close();
          child.stdout.resume();
          resolve(Number(match[1]));
        }
      });
      void closed.then(() => { cleanup(); fail(); });
    });
    return { port, stop, closed };
  } catch (err) {
    await stop();
    throw err;
  }
}
