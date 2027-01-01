import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, posix, relative, resolve, sep } from "node:path";

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "coverage", ".cache"]);
const DISALLOWED_BINARY_EXTENSIONS = new Set([
  ".db",
  ".sqlite",
  ".sqlite3",
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".dmg",
  ".pcap",
]);

const CORE_TENANT_TABLES = [
  "authorization_grants",
  "space_policies",
  "bot_identities",
  "bot_memories",
  "bot_threads",
  "bot_thread_sessions",
  "bot_messages",
  "project_handoffs",
  "bot_delegations",
  "thread_tasks",
  "thread_sessions",
  "bot_routines",
  "sod_action_ledger",
  "tool_approval_audit",
  "projects",
  "project_repo_bindings",
  "project_documents",
  "project_doc_draft_proposals",
  "project_revisions",
  "project_cross_checks",
  "milestones",
  "issues",
  "execution_runs",
  "verification_artifacts",
  "decision_briefs",
  "studio_jobs",
  "observability_events",
  "studio_schedules",
  "workspace_worktrees",
  "real_execution_state",
];

const SPACE_SCOPE_TABLES = [
  "studio_todos",
  "prompt_bookmarks",
  "session_outlines",
  "token_ledger",
  "design_assets",
  "insight_analyses",
];

// Patterns constructed dynamically so this file stays clean under its own scanner.
const LOCAL_PATH_RE = new RegExp(
  "(?:" +
    "\\/" + "Users" + "\\/[A-Za-z0-9._-]+" +
    "|" + "\\/" + "Volumes" + "\\/[A-Za-z0-9._-]+" +
    "|" + "[A-Za-z]:\\\\" + "Users" + "\\\\[A-Za-z0-9._-]+" +
    ")",
  "g",
);

const PRIVATE_IP_RE = new RegExp(
  "\\b(?:" +
    "10\\.(?:\\d{1,3}\\.){2}\\d{1,3}" +
    "|" + "192\\.168\\.\\d{1,3}\\.\\d{1,3}" +
    "|" + "172\\.(?:1[6-9]|2\\d|3[01])\\.\\d{1,3}\\.\\d{1,3}" +
    ")\\b",
  "g",
);

const SECRET_RE = new RegExp(
  "(?:" +
    "-----BEGIN [A-Z ]*PRIVATE KEY-----" +
    "|" + "gh" + "[pousr]_[A-Za-z0-9]{20,}" +
    "|" + "github_pat_[A-Za-z0-9_]{20,}" +
    "|" + "sk-[A-Za-z0-9_-]{20,}" +
    "|" + "AKIA[0-9A-Z]{16}" +
    ")",
  "g",
);

const CLIENT_FORBIDDEN_DOM_RE =
  /\b(?:document|window|localStorage|navigator)\.|<(?:div|span|p|a|button|input|textarea|select|option|form|label|img|svg|path|canvas|video|audio|ul|ol|li|h[1-6]|table|thead|tbody|tr|td|th|section|article|header|footer|main|nav|aside|pre|code|strong|em|br|hr)(?:[\s/>])|className=|onClick=/;

export function collectProjectFiles(rootDir) {
  const results = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const relPath = relative(rootDir, fullPath).split(sep).join("/");
        const ext = extname(entry.name).toLowerCase();
        const isBinary = DISALLOWED_BINARY_EXTENSIONS.has(ext);
        const content = isBinary ? "" : readFileSync(fullPath, "utf8");
        results.push({ relPath, content, isBinary, size: statSync(fullPath).size });
      }
    }
  };
  walk(rootDir);
  return results.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
}

function extractImports(content) {
  const specs = [];
  const importRe = /(?:from\s+["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|require\(\s*["']([^"']+)["']\s*\))/g;
  let match;
  while ((match = importRe.exec(content)) !== null) {
    specs.push(match[1] ?? match[2] ?? match[3]);
  }
  return specs;
}

function extractSqlStrings(content) {
  const snippets = [];
  const templateRe = /`([^`]*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^`]*)`/gi;
  const doubleQuoteRe = /"([^"\n]*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^"\n]*)"/gi;
  const singleQuoteRe = /'([^'\n]*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^'\n]*)'/gi;
  let match;
  while ((match = templateRe.exec(content)) !== null) snippets.push(match[1]);
  while ((match = doubleQuoteRe.exec(content)) !== null) snippets.push(match[1]);
  while ((match = singleQuoteRe.exec(content)) !== null) snippets.push(match[1]);
  return snippets;
}

function resolveImportTopDir(importerRelPath, spec) {
  if (!spec.startsWith(".")) return null;
  const baseDir = dirname(importerRelPath).split(sep).join("/");
  const normalized = posix.normalize(posix.join(baseDir, spec));
  return normalized.split("/")[0] ?? null;
}

export function ruleSpaceBoundary(file) {
  const violations = [];
  const isServerSource = file.relPath.startsWith("server/") || file.relPath === "index.server.ts";
  if (!isServerSource || file.relPath === "server/db/migrations.ts" || file.relPath.endsWith(".test.ts")) {
    return violations;
  }
  for (const sql of extractSqlStrings(file.content)) {
    for (const table of CORE_TENANT_TABLES) {
      const tableRe = new RegExp(`\\b(?:FROM|INTO|UPDATE|JOIN)\\s+${table}\\b`, "i");
      if (tableRe.test(sql) && !/\bspace_id\b/i.test(sql)) {
        violations.push({
          rule: "space-boundary",
          file: file.relPath,
          message: `SQL touching tenant table '${table}' must explicitly reference 'space_id'`,
        });
      }
    }
    for (const table of SPACE_SCOPE_TABLES) {
      const tableRe = new RegExp(`\\b(?:FROM|INTO|UPDATE|JOIN)\\s+${table}\\b`, "i");
      if (tableRe.test(sql) && !/\bspace_scope\b/i.test(sql)) {
        violations.push({
          rule: "space-boundary",
          file: file.relPath,
          message: `SQL touching space-scoped table '${table}' must explicitly reference 'space_scope'`,
        });
      }
    }
  }
  return violations;
}

export function ruleLayerAndSingleWriter(file) {
  const violations = [];
  const { relPath, content } = file;

  // Disallow non-entry TypeScript files at repo root (Paseo plugin compiler rule).
  if (
    !relPath.includes("/") &&
    (relPath.endsWith(".ts") || relPath.endsWith(".tsx")) &&
    relPath !== "index.server.ts" &&
    relPath !== "index.client.tsx"
  ) {
    violations.push({
      rule: "layer-and-single-writer",
      file: relPath,
      message: "Root TypeScript modules outside index.server.ts / index.client.tsx violate Paseo plugin bundling",
    });
  }

  const imports = extractImports(content);
  const isTest = relPath.endsWith(".test.ts") || relPath.endsWith(".test.tsx");

  if (relPath.startsWith("client/") || relPath === "index.client.tsx") {
    for (const spec of imports) {
      const topDir = resolveImportTopDir(relPath, spec);
      if (spec.startsWith("node:") || topDir === "server") {
        violations.push({
          rule: "layer-and-single-writer",
          file: relPath,
          message: `Client module must not import server or Node runtime '${spec}'`,
        });
      }
    }
    if (relPath !== "client/web.ts" && !isTest && CLIENT_FORBIDDEN_DOM_RE.test(content)) {
      violations.push({
        rule: "layer-and-single-writer",
        file: relPath,
        message: "Client module outside client/web.ts must use React Native primitives (no HTML/DOM/className/onClick)",
      });
    }
  }

  if (relPath.startsWith("server/") || relPath === "index.server.ts") {
    for (const spec of imports) {
      const topDir = resolveImportTopDir(relPath, spec);
      if (topDir === "client" || spec === "react" || spec === "react-native") {
        violations.push({
          rule: "layer-and-single-writer",
          file: relPath,
          message: `Server module must not import client/UI package '${spec}'`,
        });
      }
    }
    if (!isTest && relPath !== "server/db/migrations.ts" && !relPath.startsWith("server/qa/")) {
      for (const sql of extractSqlStrings(content)) {
        if (/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+verification_artifacts\b/i.test(sql)) {
          violations.push({
            rule: "layer-and-single-writer",
            file: relPath,
            message: "Only Studio's isolated runner under server/qa/ may write to verification_artifacts",
          });
        }
      }
    }
  }

  if (relPath.startsWith("shared/")) {
    for (const spec of imports) {
      const topDir = resolveImportTopDir(relPath, spec);
      if (
        spec.startsWith("node:") ||
        topDir === "server" ||
        topDir === "client" ||
        spec === "react" ||
        spec === "react-native"
      ) {
        violations.push({
          rule: "layer-and-single-writer",
          file: relPath,
          message: `Shared module must stay runtime-agnostic (disallowed import '${spec}')`,
        });
      }
    }
  }

  return violations;
}

export function ruleFailClosedAndNoSecrets(file) {
  const violations = [];
  if (file.isBinary) return violations;
  SECRET_RE.lastIndex = 0;
  if (SECRET_RE.test(file.content)) {
    violations.push({
      rule: "fail-closed-and-no-secrets",
      file: file.relPath,
      message: "Detected credential token or private key material",
    });
  }
  return violations;
}

export function ruleFrozenBaselineImmutability(file) {
  const violations = [];
  const executionPaths = [
    "server/orchestration/",
    "server/qa/",
    "server/bots/",
    "server/delivery/",
  ];
  const inScope =
    file.relPath === "index.server.ts" ||
    executionPaths.some((prefix) => file.relPath.startsWith(prefix));
  if (!inScope || file.relPath.endsWith(".test.ts")) {
    return violations;
  }
  for (const sql of extractSqlStrings(file.content)) {
    if (/\b(?:UPDATE|DELETE\s+FROM)\s+(?:project_revisions|project_documents)\b/i.test(sql)) {
      violations.push({
        rule: "frozen-baseline-immutability",
        file: file.relPath,
        message: "Execution-phase module must not mutate frozen project_revisions or project_documents",
      });
    }
  }
  return violations;
}

export function rulePublicRepoHygiene(file) {
  const violations = [];
  if (file.isBinary) {
    violations.push({
      rule: "public-repo-hygiene",
      file: file.relPath,
      message: "Disallowed binary, database, or key artifact in public repository",
    });
    return violations;
  }

  LOCAL_PATH_RE.lastIndex = 0;
  if (LOCAL_PATH_RE.test(file.content)) {
    violations.push({
      rule: "public-repo-hygiene",
      file: file.relPath,
      message: "Detected local filesystem absolute path in public repository file",
    });
  }

  PRIVATE_IP_RE.lastIndex = 0;
  if (PRIVATE_IP_RE.test(file.content)) {
    violations.push({
      rule: "public-repo-hygiene",
      file: file.relPath,
      message: "Detected private LAN IPv4 address in public repository file",
    });
  }

  return violations;
}

export const ALL_GUARDRAIL_RULES = [
  ruleSpaceBoundary,
  ruleLayerAndSingleWriter,
  ruleFailClosedAndNoSecrets,
  ruleFrozenBaselineImmutability,
  rulePublicRepoHygiene,
];

export function evaluateGuardrails(files, rules = ALL_GUARDRAIL_RULES) {
  const violations = [];
  for (const file of files) {
    for (const rule of rules) {
      violations.push(...rule(file));
    }
  }
  return violations;
}

/**
 * Double-sample graduation verifier ("错题毕业" gate):
 * A candidate rule only graduates if it catches 100% of badSamples
 * AND produces zero false positives across all goodFiles.
 */
export function verifyCandidateRule(ruleFn, { badSamples, goodFiles }) {
  const missedBad = [];
  for (const bad of badSamples) {
    const hits = ruleFn(bad);
    if (hits.length === 0) {
      missedBad.push(bad.relPath);
    }
  }

  const falsePositives = [];
  for (const good of goodFiles) {
    const hits = ruleFn(good);
    if (hits.length > 0) {
      falsePositives.push(...hits);
    }
  }

  return {
    passed: missedBad.length === 0 && falsePositives.length === 0,
    missedBad,
    falsePositives,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const rootArgIdx = process.argv.indexOf("--root");
  const rootDir = rootArgIdx !== -1 && process.argv[rootArgIdx + 1]
    ? resolve(process.argv[rootArgIdx + 1])
    : process.cwd();
  const startedAt = Date.now();
  const files = collectProjectFiles(rootDir);
  const violations = evaluateGuardrails(files);
  const durationMs = Date.now() - startedAt;

  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`[${v.rule}] ${v.file}: ${v.message}`);
    }
    console.error(`Guardrails failed: ${violations.length} violation(s) across ${files.length} files (${durationMs}ms)`);
    process.exit(1);
  }

  console.log(`Guardrails passed: 5 rules checked across ${files.length} files (${durationMs}ms)`);
}
