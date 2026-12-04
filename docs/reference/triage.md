# Email triage (m9)

Terminology: see [`glossary.md`](./glossary.md).

This page records the built pipeline. The settled target is [`docs/theory/triage.md`](../theory/triage.md) (ADR-0121, proposed). Read it before you add a rule or a floor.

The categories are `TRIAGE_CATEGORIES` in `packages/contracts/src/triage.ts`. Each category maps to an `Alfred/<Name>` Gmail label. The `email-triage` workflow is in `packages/assistant/src/triage/email-triage.ts`, and its steps and edges are in `workflow-operations.ts`.

Why the pipeline has its shape:

- **Initial-sync seed.** The OAuth callback enqueues `gmail.ingest_recent` with `triageInsertedDocs: true`, so a new account has classified mail at once. The flag is the opt-in that narrows ADR-0025's "no triage on bulk re-ingest" rule. Only callers that request triage get it.
- **Label before ask.** `open-document-ask` runs after `apply-label`, so an ask fault cannot delay or remove the label or the classified event.
- **Thread-level label collapse.** Gmail's thread view unions labels across every message in a thread. Thus `apply-label` strips every Alfred label from the sibling messages before it labels the latest message. The source of truth for siblings is Gmail itself, not the DB, so the step heals stale hand labels and labels from older deployments.
- **Todo re-suggestion.** A `done` or `dismissed` todo suppresses re-suggestion only on an identity ref (a GitHub PR, an issue, a tracker subject, an alarm), never on the bare Gmail `thread`. Every ask in the conversation reuses the thread, so a same-thread retraction must not silence the next ask.
- **Typed sender context.** `extractSenderContext` emits typed sender context so the model never parses service envelopes out of prose. Envelope parsing in the prompt was the original misclassification source.
- **Deterministic observations.** `assembleObservations` gives the cheap classifier deterministic context. The design bet of triage v3: spend determinism, not model tier.

**Classifier rubric.** The per-category rules live only in `SYSTEM_PROMPT` in `packages/assistant/src/triage/classify.ts`. Do not copy them into prose: a prose copy competes with the prompt the model sees, and the copy always loses. Read the prompt.

**Floors.** `applyFloors` folds `FLOOR_SEQUENCE` (`packages/assistant/src/triage/floors/index.ts`) over the classification. Its order is load-bearing, and its rationale lives on the sequence. A floor may only demote to recoverable noise. It never re-stamps a category the user could have acted on.

**Verification.** `agent_decision_traces` stores one `triage.classification` row per run. Verify a classifier change by a trajectory diff over these traces, not by a read of the prompt. `apps/server/src/scripts/dry-runs/triage-classification-watch.ts` owns the watch queries. Do not copy them into prose: a `->>` against a renamed trace key reads as SQL NULL, so a copied query reports zero for ever.

**Post-classification seam (ADR-0098).** `classify` publishes `email-triage.classified` on the domain bus. Triage imports nothing from its consumers. The reply-drafting gate (`packages/assistant/src/reply-drafting/post-triage.ts`) is the first consumer.
