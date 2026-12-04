# Glossary — implementation words

Domain nouns live in [`../../CONTEXT.md`](../../CONTEXT.md), which also defines
_Standing instruction_, _Evidence card_, _Observation layer_, and the object-state
_Registry_ (`IntegrationObjectDef`). This file covers only the implementation words that code comments use and
that CONTEXT.md does not define. Each entry names the module that owns the definition.

## Triage

**floor** — A deterministic step after classification that guarantees a rule the
prompt only asks for as judgment. Owner: `packages/assistant/src/triage/floors/floor.ts`
(sequence in `floors/index.ts`).

**hedge** — A second, cancellable copy of the classify request, sent only after a
healthy call would already have answered. The first answer wins. It is not a retry.
Owner: `packages/assistant/src/triage/hedge.ts`.

**verdict** — The closed outcome a floor returns (`keep`, `demote`, or `escalate`).
Only `applyFloorVerdict` turns it into a classification, so a floor cannot make an
illegal edit. Owner: `packages/assistant/src/triage/floors/floor.ts`.

**closure** — Two senses. In triage, the `done` category: the underlying request or
loop is resolved (`packages/assistant/src/triage/classify.ts`). In execution, the
ending of a workflow run that the client sees (`Workflow.closure` in
`packages/assistant/src/execution/registry.ts`).

**observation** — One persisted, source-attributed fact, for example one Gmail message.
Owner: `packages/assistant/src/knowledge/observations.ts`; shape in
`packages/contracts/src/user-model.ts`.

## User model

**observation fold** — The deterministic replay of observations into entity profiles
for one projection run. Owner: `packages/assistant/src/knowledge/gmail-kind-fold.ts`.

**projection** — A versioned read model built from observations and activated before
any consumer reads it. Owner: `packages/assistant/src/knowledge/projection.ts`. A
second sense: the integration registry calls each slug-keyed table that it derives a
"projection" (`packages/contracts/src/integrations/projections.ts`).

**refold** — A new run of the fold over newer observations. It activates automatically
only when the current fold still reproduces the checksum of the active run. Owner:
`packages/assistant/src/knowledge/refold.ts`.

## Registries and retrieval

**registry** — A boot-time map that owns one closed key space and the facts keyed by
it. Three registries use the word: the tool registry
(`packages/assistant/src/tool-runtime/internal/registry.ts`), the context-source
registry (`packages/assistant/src/context-search/registry.ts`), and the integration
registry (`packages/contracts/src/integrations/registry.ts`).

**bind** — A call-scoped, already-authenticated dependency that dispatch gives a tool
(the provider bind and the corpus bind). `packages/assistant/src/tool-runtime/context.ts`
builds the binds.

**manifest** — The declaration of a retrieval source: what it can answer and how it can
be read. Registration validates it, and only the read boundary reads it. Owner:
`packages/contracts/src/source-manifest.ts`; reader
`packages/assistant/src/context-search/manifest.ts`.
