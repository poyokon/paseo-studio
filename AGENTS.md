# Paseo Studio Engineering Guidelines

## Runtime Boundaries

Paseo compiles `index.client.tsx` and `index.server.ts` into separate bundles:

1. `client/` must never import `server/` or any `node:` module, and must use React Native primitives only (no HTML elements, `className`, `onClick`, or DOM globals outside `client/web.ts`).
2. `server/` must never import `client/`, `react`, or `react-native`.
3. `shared/` holds pure Zod contracts, types, and deterministic helpers only (no `node:` or UI imports).
4. Never place `.ts`/`.tsx` runtime code modules directly in the repository root other than `index.server.ts` and `index.client.tsx`; non-runtime scripts live in `tools/`.

## Hard Guardrails (Never Bypassed)

Run `npm run verify` on every change. The 5 mandatory guardrails in `tools/guardrails.mjs` enforce:

1. **Space Boundary**: All core repository queries and writes must explicitly bind `spaceId`.
2. **Layer Direction & Single-Writer Ownership**: Strict `client`/`server`/`shared` separation and single-writer service boundaries.
3. **Fail-Closed Auth & Secret Hygiene**: No plaintext credentials, tokens, or private keys in source, logs, decision briefs, or verification artifacts.
4. **Execution Baseline Immutability**: Execution-phase services must never mutate frozen `ProjectRevision` or `ProjectDocument` records.
5. **Public Repository Hygiene**: Automated scan blocks local filesystem paths, private network addresses, secrets, and unreviewed binary artifacts across source and test fixtures. All test fixtures must be synthetic.

## Verification Stack

- **Fast static checks**: `tsc --noEmit`, `oxlint`, and `node tools/guardrails.mjs`.
- **Lean, behavior-first tests**: `vitest` with `fast-check` property and stateful model-based tests for critical state machines (manifest hashing, idempotency, authorization revocation, optimistic locking).
- **Isolated local CI**: `npm run ci:local` verifies `HEAD` inside a detached temporary read-only worktree without touching the active working tree.
