import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, request, type ServerResponse } from "node:http";
import { extname, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolvePathWithinRoot } from "../workspaces/selector";
import { launchBackend } from "./python-preview";
import type { detectRepoChecks, ExecuteCheck } from "./repo-checks";

const PREVIEW_SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'self'; script-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
} as const;

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
};

export interface ActivePreviewServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

function proxyRead(port: number, path: string, res: ServerResponse) {
  // Forward only local read requests. No browser credentials, redirects or cookies.
  const upstream = request({ hostname: "127.0.0.1", port, path, method: "GET" }, reply => {
    res.writeHead(reply.statusCode ?? 502, {
      ...PREVIEW_SECURITY_HEADERS, "content-type": reply.headers["content-type"] ?? "application/json",
    });
    reply.on("error", () => res.destroy());
    reply.pipe(res);
  });
  upstream.setTimeout(3000, () => upstream.destroy());
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  res.on("close", () => upstream.destroy());
  upstream.end();
}

async function probe(url: string, withBackend: boolean, signal: AbortSignal) {
  const get = (path: string) => fetch(url + path, { signal, redirect: "error" });
  const page = await get("/");
  if (page.status !== 200 || !page.headers.get("content-type")?.startsWith("text/html")) {
    throw new Error("PREVIEW_ENTRY_MISSING");
  }
  const html = (await page.text()).trim();
  if (!html || !/<[a-z][\w-]*\b/i.test(html)) throw new Error("PREVIEW_ENTRY_EMPTY");
  if (/<script\b/i.test(html) && page.headers.get("content-security-policy")?.includes("script-src 'none'")) {
    throw new Error("PREVIEW_SCRIPT_BUILD_REQUIRED");
  }
  for (const match of html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)) {
    const script = new URL(match[1]!, url);
    if (script.origin !== url) throw new Error("PREVIEW_SCRIPT_EXTERNAL");
    const asset = await get(script.pathname);
    if (!asset.ok || !asset.headers.get("content-type")?.includes("javascript") || !(await asset.text()).trim()) {
      throw new Error("PREVIEW_SCRIPT_MISSING");
    }
  }
  if (!withBackend) return;
  const deadline = Date.now() + 5_000;
  do {
    const response = await get("/health/ready").catch(() => null);
    if (response?.status === 200 && response.headers.get("content-type")?.includes("application/json")) {
      const body = await response.json().catch(() => null) as {status?: string} | null;
      if (body?.status === "ready") return;
    } else {
      await response?.body?.cancel();
    }
    await delay(120, undefined, { signal });
  } while (Date.now() < deadline);
  throw new Error("PREVIEW_BACKEND_NOT_READY");
}

export async function startWorktreePreviewServer(
  root: string, plan: ReturnType<typeof detectRepoChecks>, exec: ExecuteCheck, signal: AbortSignal,
): Promise<ActivePreviewServer> {
  if (plan.build) {
    const result = await exec(plan.build, plan.build.cwd ?? root);
    if (result.exitCode !== 0) throw new Error("PREVIEW_BUILD_FAILED");
  }
  if (signal.aborted) throw new Error("PREVIEW_ABORTED");
  const assets = resolvePathWithinRoot(root, plan.publicRoot);
  if (plan.build && assets !== plan.publicRoot) throw new Error("PREVIEW_ASSET_ROOT_INVALID");
  if (!existsSync(assets) || !existsSync(resolvePathWithinRoot(assets, "index.html"))) {
    throw new Error("PREVIEW_ENTRY_MISSING");
  }
  const backend = plan.python ? await launchBackend(root, plan.python, signal) : null;
  const headers = {
    ...PREVIEW_SECURITY_HEADERS,
    "content-security-policy": plan.build
      ? PREVIEW_SECURITY_HEADERS["content-security-policy"].replace("script-src 'none'", "script-src 'self'")
      : PREVIEW_SECURITY_HEADERS["content-security-policy"],
  };
  const server = createServer((req, res) => {
    const error = (code: number) => { res.writeHead(code, PREVIEW_SECURITY_HEADERS); res.end(); };
    if (req.method !== "GET" && req.method !== "HEAD") return error(405);
    try {
      const path = new URL(req.url ?? "/", "http://127.0.0.1");
      const parts = decodeURIComponent(path.pathname).split("/").filter(Boolean);
      if (parts.some(p => p.startsWith(".") || p.includes("\\") || p.includes("\0") || p === "node_modules")) {
        return error(403);
      }
      if (backend && (path.pathname === "/health/ready" || path.pathname.startsWith("/api/"))) {
        return proxyRead(backend.port, path.pathname + path.search, res);
      }
      const name = parts.length ? parts.join("/") : "index.html";
      const target = resolvePathWithinRoot(assets, name);
      if (relative(assets, target) !== join(name)) return error(403);
      if (!existsSync(target) || !statSync(target).isFile()) return error(404);
      const data = readFileSync(target);
      res.writeHead(200, { ...headers, "content-type": MIME_BY_EXT[extname(target)] ?? "application/octet-stream" });
      res.end(data);
    } catch {
      error(403);
    }
  });
  const close = async () => {
    const stopped = new Promise<void>(done => server.close(() => done()));
    server.closeAllConnections();
    await Promise.all([stopped, backend?.stop()]);
  };
  try {
    await new Promise<void>((done, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", done);
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("PREVIEW_PORT_BIND_FAILED");
    const url = "http://127.0.0.1:" + addr.port;
    const probeController = new AbortController();
    const abort = () => probeController.abort();
    const timeout = setTimeout(abort, 8000);
    signal.addEventListener("abort", abort, { once: true });
    try {
      if (signal.aborted) throw new Error("PREVIEW_ABORTED");
      await probe(url, !!backend, probeController.signal);
    } finally {
      signal.removeEventListener("abort", abort);
      clearTimeout(timeout);
    }
    if (backend) void backend.closed.then(() => { server.close(); server.closeAllConnections(); });
    return { url, port: addr.port, close };
  } catch (err) {
    await close();
    throw err;
  }
}
