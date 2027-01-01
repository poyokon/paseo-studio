# Paseo Studio

**Paseo Studio** (`paseo-studio`) is a multi-space Project & Orchestrator software studio plugin for [Paseo](https://paseo.sh).

The workbench and sidebar follow the Paseo app language. English locales use English. Chinese and other locales, including an unset language, use Simplified Chinese. Switching languages preserves drafts and existing project and chat content.

## Core Architecture

- **Multi-Space Isolation (`Space`)**: Strictly isolated workspaces with single-writer host authority (`authorityHostId`), fail-closed persistent authorization (`AuthorizationGrant`), separation of duties, and independent quotas.
- **Project-Centered Two-Phase Workflow**:
  - **Plan & Design (Human-in-the-loop)**: Co-create versioned `ProjectDocuments` and `Project -> Milestones -> Issues` trees with live Bot chat and draft proposals, then atomically freeze an immutable `ProjectRevision`.
  - **Build / Test / Deploy (Orchestrator-Centered)**: Dispatch a coding agent into an isolated Git worktree, run deterministic lint/test checks, serve a hardened local preview, and merge only after an approved brief and an explicit delivery grant.
- **Four-Layer Decision Briefs**: Every review converges on Requirements & Authority, Solution & Cost, Observed Verified Behavior (written exclusively by Studio's isolated runner), and an actionable four-way decision (`fix_now` / `ask` / `defer` / `ship`) with optimistic locking.

## Scope

The main branch keeps only the core delivery loop (Project → documents → freeze → worktree run → checks → preview → brief → approve → merge) plus Bot chat, delegation, and handoff. Earlier peripheral modules (credential vault, tool gate, observability, exploratory QA, model ledger, design assets, updater) were removed to keep the surface small; they remain available in Git history. Schema version 8 identifies Bot proposals by their originating thread within the same space and project. It preserves proposal bodies and prior decisions.

## Reviewing a plan

Open Plan & Design and select a project conversation. Use the repository picker to preview a filtered tree and up to five files from the local default branch. Studio reads committed Git blobs only. Binary, oversized and potentially sensitive files can be omitted. Check the preview for private information before sending. Sending shares that snapshot with the selected Bot provider for one turn. The preview expires after ten minutes.

GitHub checks are optional. They require a GitHub origin and an authenticated GitHub CLI on the host. Studio reports a bounded sample of push runs for the same commit, including failed jobs and steps. This summary excludes raw logs and does not determine merge eligibility.

Open a proposal to load its full text. Accepting it creates a draft only if the content still matches the reviewed version. Paused spaces allow reading without acting on proposals.

## Candidate checks and local previews

Studio runs checks in the candidate worktree. Root Python projects use pytest when declared or configured, otherwise unittest discovery under `tests/`. A locked uv project uses `uv sync --locked --offline`. Studio runs npm tests in each detected package at the root and in `web/`. A root container without a test script may defer to the web package. Missing npm dependencies require a warm offline cache and a lockfile for automatic setup. A missing command, nonzero exit, unknown test summary or zero passing tests in a required suite blocks the decision brief. Lint and setup contribute no tests.

For a web build, `npm run build` must produce `dist/index.html` and its referenced local scripts. Plain static previews require an actual index page and keep scripts disabled. Python previews require a single `src/app.py` or `src/<package>/app.py` exposing WSGI `application` or ASGI `app` with Uvicorn installed. Studio starts it on loopback and requires JSON with `status` equal to `ready` from `GET /health/ready`. The preview forwards read requests for that endpoint and `/api/` without browser credentials. Use isolated test data. Repository code runs locally, so only bind trusted projects.

## Project Structure

- `index.server.ts` & `server/` — Paseo daemon subprocess runtime, SQLite migrations, authorization, idempotency, and orchestration services.
- `index.client.tsx` & `client/` — Cross-platform React Native UI for the independent `Studio` workbench screen.
- `shared/` — Pure Zod schemas, RPC contracts, and deterministic shared utilities (no Node.js or React runtime imports).
- `tools/` — Architectural guardrails, public-content scanner, Vitest config, and read-only worktree local CI runner.

## Verification

```bash
npm install
npm run verify      # typecheck + Oxlint + 5 architectural guardrails + Vitest
npm run ci:local    # run full verification in an isolated read-only Git worktree
```

## License

Apache-2.0
