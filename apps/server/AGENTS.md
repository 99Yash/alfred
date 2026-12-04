# Alfred Server App Guidance

`apps/server` is the composition and bootstrap layer. It wires package-owned services, starts workers and bridges, binds the HTTP server, and shuts resources down in dependency-safe order.

## Composition Root

- `apps/server` wires and boots only. Put business rules, persistence, provider behavior, queue mechanics, and reusable workflow logic in the owning package. Do not grow `index.ts`, `runtime.ts`, or scripts into domain code.
- Initialize resources at startup rather than module load, and preserve graceful shutdown for every resource started here.

## Built-Ins And Scripts

- Keep built-in workflows and agents as thin adapters over the owning modules. Move reusable behavior to its owner; do not copy it into a built-in.
- Smoke, probe, repair, and backfill scripts reuse production boundaries and make destructive intent explicit.
- In scripts that open Redis-backed queues, use `closeScriptResources(agentQueue.close, ...)` in `finally`. Pass other queue or worker closers in dependency order; the helper keeps cleanup best-effort and closes Redis and database connections last.
