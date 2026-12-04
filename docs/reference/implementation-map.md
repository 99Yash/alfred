# Implementation map

The module directories under `packages/assistant/src/` name the flows. Each file states
what it owns in its header comment, and `pnpm check:architecture -- --print-graph` prints
the module graph. This page keeps only the facts that a directory listing and a header
do not give.

Related pages:

- Behavior per flow: [`docs/theory/product-flow.md`](../theory/product-flow.md)
- Triage behavior: [`triage.md`](./triage.md)
- Tool-runtime boot seams: [`tool-runtime-map.md`](./tool-runtime-map.md)
- Package boundaries: [`architecture.md`](./architecture.md)
- Which table holds which concept: [`../theory/context-graph.md`](../theory/context-graph.md)

## Single writers

No gate enforces these. A second writer is a review finding.

- `packages/assistant/src/triage/store.ts` is the one classifier writer of `email_triage`.
  Two other writers exist: the user override in
  `packages/http/src/sync/write/triage-tags.ts`, and the relabel sweep in
  `packages/assistant/src/triage/gmail-reconcile.ts`, which repoints a row to a live
  document.
- `packages/assistant/src/triage/tags.ts` is the one writer of Alfred triage labels in
  Gmail. `packages/http/src/me.ts` removes the `UNREAD` label on a user click; it writes
  no triage label.
- `packages/assistant/src/triage/floors/floor.ts` is the only writer of demotion rules.
- `insertObservation` in `packages/assistant/src/knowledge/observations.ts` is the one
  write seam of the `observations` table.

## Rules that the code does not show

- A builtin workflow runs from its code object. It has a `workflows` row, but it never
  pins a database revision (`packages/assistant/src/execution/resolve-workflow.ts`).
- The agent tool loop does not run in the durable execution engine (ADR-0051).
- The chat charter prompt carries no user facts. The model fetches them through tools.
- `packages/assistant/src/tool-runtime/dispatch.ts` and
  `packages/assistant/src/tool-runtime/builtin-tools.ts` are tool leaves free of provider
  and database graphs.

## Why triage has many small files

The split is by guarantee, not by pipeline stage:

1. A one-writer invariant is a whole file (`store.ts`, `tags.ts`, `floors/floor.ts`), so a
   second writer is visible in review.
2. `FLOOR_SEQUENCE` and its positional driver in `floors/index.ts` make the floor order
   compiler-checked. The sequence holds one floor today (`override`).
3. Some files exist only to answer in code a question that the prompt would otherwise
   answer.
4. A leaf such as `rationale.ts` and the boot-port adapters exist to break import cycles.
5. `workflow-operations.ts` and `classify.ts` hold the step orchestration, the trace
   plumbing, and the prompt rubric. They grew by accretion.

Triage is not self-contained. Standing instructions live in `knowledge`, the steps run on
`execution`, the consumer adapters live in `runtime/adapters`, and reply drafting is a
separate workflow in `reply-drafting`.
