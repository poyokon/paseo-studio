import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { CheckExecutionOutput } from "../qa/gates";
import { resolvePathWithinRoot } from "../workspaces/selector";

export interface ArgvCheckSpec {
  command: string;
  args: string[];
  label: string;
  cwd?: string;
}

export type ExecuteCheck = (spec: ArgvCheckSpec, cwd: string) => Promise<{
  exitCode: number; stdout: string; stderr: string; durationMs: number;
}>;

// Keep credentials and production configuration out of the child environment.
export function candidateEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { CI: "true", NO_COLOR: "1", NODE_ENV: "test",
    PYTHONDONTWRITEBYTECODE: "1", PYTHONNOUSERSITE: "1", UV_PYTHON_DOWNLOADS: "never" };
  for (const key of ["PATH", "SystemRoot", "PATHEXT", "TMPDIR", "TMP", "TEMP", "LANG",
    "UV_CACHE_DIR", "UV_PYTHON_INSTALL_DIR", "npm_config_cache", "NPM_CONFIG_CACHE"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export function detectRepoChecks(root: string) {
  const setup: ArgvCheckSpec[] = [];
  const lint: ArgvCheckSpec[] = [];
  const tests: ArgvCheckSpec[] = [];
  const missing: string[] = [];
  const file = (path: string) => resolvePathWithinRoot(root, path);
  const has = (path: string) => existsSync(file(path));
  const hasWeb = has("web/package.json");
  const python = has("pyproject.toml") || has("pytest.ini") || has("setup.py");
  const locked = python && has("uv.lock");
  const interpreter = locked
    ? join(file(".venv"), process.platform === "win32" ? "Scripts/python.exe" : "bin/python")
    : "python3";
  const py = (...args: string[]) => ({
    command: interpreter, args: ["-B", "-m", ...args], label: "python -m " + args.join(" "),
  });
  if (python) {
    const config = has("pyproject.toml") ? readFileSync(file("pyproject.toml"), "utf8") : "";
    if (locked) setup.push({ command: "uv", args: ["sync", "--locked", "--offline"], label: "uv sync --locked --offline" });
    if (/^\[tool\.ruff\]/m.test(config)) lint.push(py("ruff", "check", "."));
    if (/^\[tool\.mypy\]/m.test(config)) lint.push(py("mypy", "src", "tests"));
    tests.push(/\bpytest\b/.test(config) || has("pytest.ini") || has("tests/conftest.py")
      ? py("pytest", "tests") : py("unittest", "discover", "-s", "tests"));
  }

  let publicRoot = root;
  let build: ArgvCheckSpec | undefined;
  for (const sub of [".", "web"]) {
    const pkg = file(join(sub, "package.json"));
    if (!existsSync(pkg)) continue;
    const cwd = file(sub);
    const { scripts = {} } = JSON.parse(readFileSync(pkg, "utf8"));
    const npm = (...args: string[]) => ({
      command: "npm", args, cwd, label: sub + ": npm " + args.join(" "),
    });
    if (has(join(sub, "package-lock.json")) && !has(join(sub, "node_modules"))) {
      setup.push(npm("ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"));
    }
    if (scripts.lint) lint.push(npm("run", "lint"));
    if (scripts.test) tests.push(npm("test"));
    else if (sub === "web" || !hasWeb) missing.push(sub + ": npm test");
    if (sub === "web" || !hasWeb) {
      publicRoot = scripts.build ? join(cwd, "dist") : cwd;
      build = scripts.build ? npm("run", "build") : undefined;
    }
  }
  if (python && !hasWeb && has("web")) missing.push("web/package.json");
  if (!tests.length && !missing.length) missing.push("test command");
  if (!lint.length) lint.push({ command: "git", args: ["diff", "--check", "HEAD~1..HEAD"], label: "git diff --check" });
  return { lint: [...setup, ...lint], tests, missing, publicRoot, build, python: python ? interpreter : undefined };
}

// Only runner summaries count. In particular, process success and skipped tests are not evidence.
export function testCounts(output: string): { passed: number; failed: number } {
  const text = stripVTControlCharacters(output);
  const ran = /^Ran (\d+) tests? in /m.exec(text);
  if (ran) {
    const skipped = Number(/skipped=(\d+)/.exec(text)?.[1] ?? 0);
    const failed = Number(/failures=(\d+)/.exec(text)?.[1] ?? 0) + Number(/errors=(\d+)/.exec(text)?.[1] ?? 0);
    return { passed: Math.max(0, Number(ran[1]) - skipped - failed), failed };
  }
  const node = /^(?:#|ℹ)\s+pass\s+(\d+)\s*$/mu.exec(text);
  if (node) return { passed: Number(node[1]), failed: Number(/^(?:#|ℹ)\s+fail\s+(\d+)/mu.exec(text)?.[1] ?? 0) };
  const summary = text.split("\n").findLast(line =>
    /^\s*Tests\s*:?\s+\d+ (passed|failed|skipped)\b/.test(line) ||
    /^(?:=+\s*)?\d+ (passed|failed|skipped|error).*\bin [\d.]+s/.test(line)) ?? "";
  return {
    passed: Number(/(\d+) passed/.exec(summary)?.[1] ?? 0),
    failed: Number(/(\d+) failed/.exec(summary)?.[1] ?? 0) + Number(/(\d+) errors?\b/.exec(summary)?.[1] ?? 0),
  };
}

export async function runChecks(
  exec: ExecuteCheck, root: string, commands: ArgvCheckSpec[],
  test?: { assertionDelta: number; missing: string[] },
): Promise<CheckExecutionOutput> {
  const summary = (test?.missing ?? []).map(name => "Missing " + name);
  const logs: string[] = [];
  let durationMs = 0;
  let executedTestCount = 0;
  let exitCode = 0;
  let passed = commands.length > 0 && !summary.length;
  for (const spec of commands) {
    const out = await exec(spec, spec.cwd ?? root);
    const combined = out.stdout + "\n" + out.stderr;
    const counts = test ? testCounts(combined) : undefined;
    const ok = out.exitCode === 0 && (!counts || (counts.passed > 0 && counts.failed === 0));
    passed &&= ok;
    exitCode ||= out.exitCode;
    durationMs += out.durationMs;
    if (counts) executedTestCount += counts.passed + counts.failed;
    logs.push(spec.label + "\n" + combined);
    summary.push(spec.label + (ok ? " passed" : " failed") + " (exit " + out.exitCode +
      (counts ? ", " + counts.passed + " passed, " + counts.failed + " failed" : "") + ")");
    if (!ok && !test) break;
  }
  return { passed, exitCode, executedTestCount, durationMs, assertionDelta: test?.assertionDelta ?? 0,
    rawLog: logs.join("\n") || summary.join(", "), summary: summary.join("; ") };
}
