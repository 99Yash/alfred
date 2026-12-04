# Cold-start research (m11, v2)

Per ADR-0011 + ADR-0022 (v2 amendment) alfred runs one lifetime-once self-research pass per user at signup, extracts structured `user_facts` proposals from it, and stores the synthesized research as a `memory_chunks` row for later semantic recall. The workflow is `packages/assistant/src/knowledge/cold-start/cold-start-research.ts`.

**v2 replaces the stranded single Perplexity Sonar Deep Research call with the agent harness**, run bounded inside the deterministic onboarding workflow over `system.web_search`. The Sonar account lost billing; the agent path rides the Google key we already hold.

**Scope is the account holder only.** Company, role, team, and publicly attested relationship/family facts may land as `user_facts`/`memory_chunks` _about the user_; third parties get at most a one-line relation mention, never recursive research or their own rows.

**Relation guard** (threaded through the aspect briefs + synthesis prompt + extractor): attestation, not fame; never infer from a shared surname/city/coincidence; hedge or omit low confidence; for a public-figure relative, one clause on why they're notable; for minor children, "exists / how many" is the most that's reported.

**v2.0 is web-only** because new users default to `gated`, which would park live Gmail/Calendar reads in a watcher-less onboarding run. Read-only Calendar and Gmail search aspects are a v2.1 follow-up, gated on the run-scoped autonomy override.

## Idempotency & trigger

- There is no input-level `force` toggle (it would let any authenticated user spam expensive runs through `/api/agent/runs`). To re-research a user, cancel the prior `agent_runs` row first so the new insert clears the dedup index.
- The OAuth callback is the trigger because Google is currently the only integration contributing signals beyond the user row. When more integrations land, the trigger should move to whatever signal indicates "onboarding finished."
