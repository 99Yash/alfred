# Architecture

This page keeps only what the gates, the types, and the code do not tell you.
`pnpm check:architecture`, `pnpm check:web-boundaries`, `pnpm check:exports`, and
oxlint enforce the import graph. Read their failure messages for the rules they own.

## Composition

`createAssistantRuntime` at `@alfred/assistant/runtime` is the only process-facing
door. A host process builds one runtime and drives `start` and `stop`. The runtime
adapters have no export subpath, so they stay private. Exception: the wildcard
subpaths `./execution/*`, `./chat/*`, `./triage/*`, and `./tool-runtime/*` in
`packages/assistant/package.json` export every file of those modules, which includes
their queues and workers.

`@alfred/api` is deleted. ADR-0089 moved product behavior and runtime composition to
`@alfred/assistant` and HTTP adaptation to `@alfred/http`. See the
[active structure plan](../plans/agent-friendly-module-structure.md).

In `@alfred/assistant/triggers`, a "trigger" is a published domain occurrence. It is
not a workflow trigger definition or schedule; automation owns those. Durable delivery
to several independent consumers is not complete. Realtime outbox and SSE updates use
the separate `publishEvent` interface.

A trigger consumer lives beside the state it drives. The object-state fold consumers
live in `packages/assistant/src/connections/object-state/activity-consumer.ts`, beside
their reducers and store. Runtime adapters hold registration and cross-module
composition only, never provider lifecycle code. For example,
`packages/assistant/src/runtime/adapters/github-activity.ts` joins the `connections`
reducer to the `knowledge` writer.

The connections route aggregate (`packages/http/src/connections/index.ts`) does not
import or mount MCP implementation details. The HTTP composition root mounts MCP
directly.

## Package boundaries

The server-side packages reach Node-only modules (`pg`, `drizzle-orm`) transitively. **Never import them into `apps/web`'s runtime bundle.** They are enumerated once, in the marked block below — this paragraph deliberately names none of them, because a second enumeration is a second thing to keep true and nothing gates prose outside the markers.

Allowed in `apps/web`: <!-- browser-safe-packages:start -->

- `import type { App } from '@alfred/http'` — type-only, stripped at build time, safe.
- `import { ... } from '@alfred/contracts'` — browser-safe shared Zod schemas, inferred types, constants, and small boundary helpers.
- `import { ... } from '@alfred/sync'` — Replicache keys, mutators, and synced read-model schemas.
- `import { treaty } from '@elysiajs/eden'` — client-side.
- `import { createAuthClient } from 'better-auth/react'` — client-side.

<!-- browser-safe-packages:end -->

Forbidden in `apps/web`: <!-- forbidden-runtime-packages:start -->

- Any non-type import of `@alfred/http`, `@alfred/auth`, `@alfred/db`, `@alfred/env`.
- Any non-type import of `@alfred/ai` (contains server-only AI SDK providers).

<!-- forbidden-runtime-packages:end -->

`BROWSER_ENTRY_APPS` and `NODE_ONLY_APPS` in
[`scripts/web-boundaries.mjs`](../../scripts/web-boundaries.mjs) declare by hand which
apps reach a browser bundle. The classification itself is not enforced — an app filed
under `NODE_ONLY_APPS` leaves the fence narrow, and the only check against that is that
a Node-only app holding an `index.html` is reported.

## Architecture baseline

[`scripts/module-architecture-baseline.json`](../../scripts/module-architecture-baseline.json)
permits debt to shrink and refuses new debt. It records cycles only. Use `pnpm check:architecture -- --print-graph` for the current
graph.

Change the baseline only for an accepted ADR that changes the target structure, or for a
path rename that keeps an existing exception. Never change it to make a failure pass.
Each exception needs an owner, a reason, and a removal phase.

Two branches that each regenerate the baseline can merge into a cycle that neither
branch declared. The `sccs` lists catch this: the merged file contradicts itself, and the
check refuses it. The `-merge` attribute in `.gitattributes` is a convenience for a local
merge. It is not the guard.

## Verification lanes

`pnpm verify` and `pnpm verify:db` are local gates. A CI job must not call them. The
`dbBackedSkip` helper throws when `CI` is set and a service variable is absent, so CI
keeps `pnpm verify:fast` and the per-package test jobs.

`test:deterministic` excludes `@alfred/db`, because two of its suites fail when no Redis
answers. Delete the exclusion when those suites skip on an absent Redis.

## Evals

The evals are not in this repo, because the cases come from the owner's production data.
They live in the private repo `99Yash/alfred-evals`
([ADR-0133](../decisions/ADR-0133-evals-carry-the-product-direction-langfuse.md),
amendment 2026-12-03). Clone it at `packages/assistant/evals/`, which `.gitignore`
ignores:

```sh
git clone git@github.com:99Yash/alfred-evals.git packages/assistant/evals
pnpm --filter @alfred/assistant eval <suite>
```

Public CI does not type-check an eval. When you change a function that an eval imports,
run `check-types` in `packages/assistant` with the clone present. No machine lints or
formats an eval, and the private repo has no CI yet.

## Web organization

- A route entry file holds the route declaration, parameter and search validation,
  loaders, and feature composition. Feature code lives in its private route directory
  (for example `routes/-chat`). Put code in top-level `components`, `hooks`, or `lib`
  only when two or more features use it.
- Preview and debug surfaces must not trigger production writes, background work, analytics, or provider calls; gate internal routes from production where appropriate.

## Environment variables

`apps/server` loads `apps/server/.env`; `apps/web` loads browser-safe `VITE_*` keys from `apps/web/.env`. The root `.env.example` is the combined reference template.

When adding a new server env var: update `packages/env/src/server.ts` and `.env.example`. When adding a browser env var, update `apps/web/src/vite-env.d.ts`, `.env.example`, and the web code that reads `import.meta.env`.

`ENTITY_ID_NAMESPACE` (ADR-0067) is the HMAC namespace for content-addressed stable entity IDs. Back it up like an auth secret: a change remints every stable entity ID on replay and breaks every external reference to those IDs. The P1 projection must fail closed if it is absent.
