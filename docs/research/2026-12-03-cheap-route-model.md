# The model for the `cheap` route

Date: 2026-12-03. Scope: the `cheap` entry of `MODEL_ROUTES` in `packages/ai/src/provider.ts`. Read-only research plus one isolated probe. No product code and no route changed. The owner decides the model.

Status: research input, not a decision.

Source keys (each fact in this file has one of these keys):

| Key | Source | Read on |
| --- | --- | --- |
| [G-models] | Gemini models page, https://ai.google.dev/gemini-api/docs/models | 2026-12-03 |
| [G-price] | Gemini pricing, https://ai.google.dev/gemini-api/docs/pricing | 2026-12-03 |
| [G-so] | Gemini structured output, "Limitations" and "Simplifying complex schemas", https://ai.google.dev/gemini-api/docs/structured-output | 2026-12-03 |
| [O-so] | OpenAI Structured Outputs, "Supported schemas", https://developers.openai.com/api/docs/guides/structured-outputs | 2026-12-03 |
| [A-so] | Anthropic structured outputs, "JSON Schema limitations" and "Schema complexity limits", https://platform.claude.com/docs/en/build-with-claude/structured-outputs | 2026-12-03 |
| [MD] | models.dev catalog, https://models.dev/api.json (the source of `db:sync-prices`) | 2026-12-03 |
| [AA] | Artificial Analysis, GPT-6 Luna vs Gemini 3.5 Flash-Lite, https://artificialanalysis.ai/models/comparisons/gpt-6-luna-vs-gemini-3-5-flash-lite | 2026-12-03 |
| [AA-haiku] | Artificial Analysis Haiku 5.5 read-out, relayed by https://postcutoff.com/p/2026-10-07-artificialanlys-haiku-5-5-index-43 and https://emergent.sh/learn/claude-haiku-5-5-vs-gpt-6-luna (not read at artificialanalysis.ai directly) | 2026-12-03 |
| [Luna-2nd] | Secondary GPT-6 Luna write-ups: https://mxchat.ai/gpt-6-luna-pricing-reasoning-effort (68 calls), https://www.datacamp.com/blog/claude-haiku-5-5-vs-gpt-6-luna (24 decisions), https://ofox.ai/blog/gemini-4-hydrogen-vs-claude-haiku-5-5-vs-gpt-6-luna (triage set) | 2026-12-03 |
| [SDK] | Installed `@ai-sdk/anthropic` 4.0.112, `@ai-sdk/openai` 4.0.126, `@ai-sdk/google` 4.0.129, `dist/index.js` | 2026-12-03 |
| [PROBE] | `references/scratch/cheap-model-probe/probe.ts` and its `result-*.json` files (gitignored), run through the Cloudflare gateway on 2026-12-03 | 2026-12-03 |
| [REPO] | This repo at `harness-eval-cases` 9fe7d4fbb | 2026-12-03 |

## 1. Summary

**Recommendation: `cheap` = `claude-haiku-5-5` at reasoning `none`, with `gpt-6-luna` at `none` as the fallback leg, and `strictJsonSchema: false` for the OpenAI leg. Keep one route; do not split it now.**

- Today the chat memory extractor has no working leg. Gemini 2.5 Flash-Lite **and** the Gemini 3.8 Flash fallback both reject `chatMemoryExtractionResultSchema` with "too many states for serving". Gemini 4 Hydrogen rejects it too [PROBE]. A 400 does not switch legs (`withFallback`), so each extraction fails.
- Haiku 5.5 is the only candidate that accepted every production schema with no change. It gave the correct propositions on the synthetic thread: the corrected employer as `user_correction`, no head count, and no weather [PROBE].
- Haiku 5.5 costs the same list rate as GPT-6 Luna ($0.10 / $0.50) and almost the same as Flash-Lite 2.5 ($0.10 / $0.40). Its tokenizer counts the same text as 1.6 to 1.7 times more tokens, so one call costs about 1.8 times a Flash-Lite 2.5 call [PROBE]. At Alfred's volume that is about $1 to $2 more each month (section 6).
- Haiku 5.5 is slower than Flash-Lite 2.5: median 1.7 s against 0.8 s for one triage call, and 3.4 s for one chat memory extraction [PROBE]. No `cheap` caller waits on the reply in the chat turn except the failed-write judge, which has a 10 s budget.

## 2. Callers of `route("cheap")`

Found with `grep -rn 'route("cheap")' packages apps --include=*.ts`, without `dist` and tests [REPO]. "Background" means that no user waits on the call.

| Caller | Task | Output | Schema | Input size | Output cap | Latency need |
| --- | --- | --- | --- | --- | --- | --- |
| `assistant/src/triage/classify.ts:490` | Email triage label (ADR-0051, ADR-0121) | object | `triageClassificationSchema`: 1 enum of categories, number, string, 2 optional nullable sub-objects (`documentAsk`, `collabActivity`) | system prompt ~1.8k tokens + email + observations + standing instructions up to 12,000 chars | 400 | Background, but per email; hedged after 2.5 s (`TRIAGE_CLASSIFY_HEDGE_MS`), 30 s total |
| `assistant/src/knowledge/extractor.ts:135` | Chat memory extraction at the end of a thread | object | `chatMemoryExtractionResultSchema`: array `max(20)` of an object with 4 enums, 1 optional field, a 4-way union value that includes a record, and a cross-field `superRefine` on `subjectRef` | transcript up to 12,000 chars | 2,000 | Background workflow step, 120 s |
| `assistant/src/knowledge/extraction.ts:109` | Daily fact extraction from one document | object | array `max(20)` of `{key, value, confidence, rationale}`, `value` is `modelFactValueSchema` | document up to 12,000 chars + 30 known facts | 2,000 | Background, 120 s |
| `assistant/src/knowledge/cold-start/extract.ts:121` | Cold-start facts from web research | object | array `max(20)` of 5 fields, `sourceUrls` array `max(5)` | research text + citations | 4,000 | Background, 120 s |
| `assistant/src/skills/distill.ts:98` | Skill distillation (title + body) | object | 2 strings (`body` up to 8,000 chars) | user prompt + memory facts | 4,000 | User waits on "learn skill", 120 s |
| `assistant/src/chat/failed-write-report.ts:100` | Does the reply admit a failed write? | object | 1 enum (3 values) + 1 string | reply excerpt up to 8,000 chars + failed calls | 200 | **In the chat turn** (finalize guard), 10 s |
| `assistant/src/chat/chat-follow-ups.ts:58` | Up to 3 follow-up prompts (ADR-0112) | object | `{followUps: string[]}` | up to 6,000 chars | 200 | Background, after the completed frame, 10 s |
| `assistant/src/chat/chat-thread-title.ts:94` | Thread title | text | none | up to 2,000 chars | 32 | Background, 15 s |
| `assistant/src/connections/ingestion/delivery-alert-copy.ts:43` | Broken-connection email copy | object | 2 strings | one connection description | 600 | Background, 20 s |
| `packages/assistant/evals/harness-cited-write.eval.ts:213` | Eval arm for the chat extractor | object | as the extractor | synthetic | 2,000 | Eval |
| `ai/src/scripts/verify-capture-output.ts`, `server/.../smoke-metered.ts`, `smoke-triage-clickup.ts` | Smokes and scripts | mixed | — | — | — | — |

So the route carries two kinds of work: **structured extraction** with enum-tagged arrays (memory, documents, cold start, triage), and **short text or small objects** (titles, follow-ups, alert copy, the failed-write judge, distill).

## 3. Earlier model decisions this research does not reopen

- ADR-0051: triage uses the cheap model on every email, made smart by deterministic context, not by a bigger model. A Haiku-class model keeps that shape: it is the cheap tier of its vendor, not a boss model.
- ADR-0112: follow-ups are one cheap call after each completed reply; the measured cost was $0.000042 to $0.000048 for each call.
- ADR-0077 amendments 2026-11-18 and 2026-11-19: chat (`standard`, `deep`) runs Haiku 5.5. 2026-11-25 (comment in `provider.ts`): `boss` runs Haiku 5.5 at `high`. The `compactor` runs Haiku 5.5. So Haiku 5.5 is already the most-used model on the gateway, with a price row and a context window (`prices.ts:120`).
- `docs/research/claude-haiku-default-model.md` (2026-11-08) already named the `cheap` route as a "plausible Haiku 5.5 candidate"; this file is the measurement it asked for.
- ADR-0078 (2026-08-09 amendment): the provider packages own model mechanics. So the recommendation uses provider options only, not new adapter code.
- Wired legs (`provider-adapter.ts`): `anthropicLeg`, `googleLeg`, `openAiLeg` (Responses API, `store: false`, non-strict **tools**), all through the Cloudflare AI Gateway with Unified Billing. Models in routes today: `claude-haiku-5-5`, `gpt-6-luna`, `gemini-3.8-flash`, `gemini-2.5-flash-lite`, plus `gemini-2.5-flash` and `claude-sonnet-4-6` for media.

## 4. Candidates

Prices are USD per 1M tokens, standard tier.

| Model | Input / output / cached input | Gateway (Unified Billing) | Reasoning at route `none` | Gemini / OpenAI / Anthropic schema behavior | Notes |
| --- | --- | --- | --- | --- | --- |
| `gemini-2.5-flash-lite` (today) | $0.10 / $0.40 / $0.01 [G-price] | accepted [PROBE] | off | Rejects the chat memory schema ("too many states") [PROBE] | Google limits 2.5 access "to users who have actively used them in the past" and points new work to 3.5 Flash-Lite or Gemini 4 Hydrogen [G-models]. Not deprecated yet. |
| `gemini-3.5-flash-lite` | $0.30 / $2.50 / $0.03 [G-price] | **403, code 2049**: "Unified Billing does not support the 'gemini-3.5-flash-lite' model for google-ai-studio" [PROBE] | — | not measured | Output rate is 5x Haiku or Luna. AA Intelligence Index 12, time to first answer token 4.67 s on AA tasks [AA]. `gemini-flash-lite-latest` is an alias of the same model [MD]. |
| `gemini-3.8-flash` (today's fallback) | $0.75 / $3.75 / $0.075 until 2026-12-31; **$1.50 / $7.50 from 2027-01-01** [G-price] | accepted [PROBE] | cannot turn off; the SDK maps `none` to `low` [PROBE] | Rejects the chat memory schema [PROBE] | Triage median 7.3 s (4.5 to 7.3 s) [PROBE]. |
| `gemini-4-hydrogen` | $1.50 / $7.50 [G-price] | accepted [PROBE] | cannot turn off (`low`) | Rejects the chat memory schema [PROBE] | Spent all 32 title tokens on thinking and returned an empty title [PROBE]. 15x Haiku's input rate. Not a cheap-tier model. |
| `gpt-6-luna` | $0.10 / $0.50 / $0.01 (cache write $0.125) [MD] | accepted [PROBE] | `none` is supported [Luna-2nd] | With the SDK default `strictJsonSchema: true` [SDK], OpenAI rejects **both** the chat memory and the triage schema: strict mode needs every property in `required` [O-so], and these schemas have optional fields (`subjectRef`, `documentAsk`). With `strictJsonSchema: false`, triage passes; chat memory fails the app-side parse because the model wrote `subjectRef: "user"` on user propositions, which the `superRefine` forbids [PROBE]. | AA (non-reasoning) index 9, time to first answer token 1.33 s [AA]. Title median 0.85 s, triage median 1.4 s [PROBE]. |
| `claude-haiku-5-5` | $0.10 / $0.50 / $0.01 (5 min write $0.125); $0.50 / $2.50 above a 100k-token prompt [MD] | accepted [PROBE] | off (0 reasoning tokens) [PROBE] | Accepted all three probe schemas [PROBE]. The SDK sends a schema with an open object (`z.record`) or more than 24 optional fields through a forced `json` tool, not through the grammar [SDK]; the API itself refuses `maxItems`, `maxLength`, numeric bounds, and `additionalProperties` other than `false` in grammar mode [A-so]. | Ignores `temperature` (the SDK drops it with a warning) [PROBE]. Tokenizer: the triage prompt was 3,122 tokens against 1,808 on Gemini and 1,906 on Luna [PROBE]. AA index 43 at `max` (the leading small model); no AA number at `none` was found [AA-haiku]. |

Not probed: `gpt-5.4-nano` and `gpt-5-nano` are deprecated in [MD]. GPT-6 Astra and Sol do not accept `none` [Luna-2nd]. `gemini-decision-1` ($0.10 input, zero output tokens, a separate Decisions API for yes/no, choice and score) could suit triage later, but `@ai-sdk/google` does not call that API [G-price], [G-models].

### Schema limits, by vendor

- **Gemini** [G-so]: the API compiles the schema into a state machine with limits on total states, branching, and depth. `maxItems` "duplicate[s] the item schema for each counted position"; optional properties, enums, and `anyOf` branches multiply branches; property names cost states by length. `minLength`/`maxLength` are ignored. So `z.array(item).max(20)` over a 9-field item with 4 enums and a 4-way union is the likely cause of the rejection on every Gemini model tried, newest included. The schema fix in progress elsewhere should drop the `max(20)` from the wire schema (keep it in the app parse) and avoid the union.
- **OpenAI strict** [O-so]: every property in `required`, `additionalProperties: false` on every object (so a `z.record` value is not allowed), up to 5,000 properties, 10 levels, 1,000 enum values. Optional fields become `T | null`.
- **Anthropic** [A-so]: at most 24 optional parameters and 16 union-typed parameters for each request; "Schema is too complex for compilation" beyond internal limits; first use of a schema pays a compile delay, cached 24 h. No numeric or length bounds, `minItems` only 0 or 1.

## 5. Probe

What: `references/scratch/cheap-model-probe/probe.ts`. It imports the production `SYSTEM_PROMPT`, `extractPropositionsFromThread` (with its `generate` seam), and `chatMemoryExtractionResultSchema` for chat memory, and the production triage `SYSTEM_PROMPT` and `triageClassificationSchema` for triage. It builds each leg with `probeRoute(<leg>, "none")`, so the provider adapter and the reasoning mapping are the production ones. It sends one synthetic thread, one synthetic payment-failure email, and one tiny title prompt, 3 rounds each. It uses raw `generateText` with no metering, so it writes no `api_call_log` row. Cost uses `computeCost` from `prices.ts` with published list rates (the local price table was not reachable). Total spend: **$0.029**.

Median of 3 (ms), tokens, and cost of one call:

| Model | Chat memory | Triage | Title |
| --- | --- | --- | --- |
| `gemini-2.5-flash-lite` | **400 too many states** | 834 ms, 1,808 in / 58 out, $0.00020 | 617 ms, $0.000007 |
| `gemini-3.5-flash-lite` | 403 gateway | 403 gateway | 403 gateway |
| `gemini-3.8-flash` (`low`) | **400 too many states** | 7,255 ms, 1,808 / ~95, $0.0017 | 2,361 ms, $0.00006 |
| `gemini-4-hydrogen` (`low`) | **400 too many states** | 2,990 ms, 2,278 / ~350 (~240 thinking), $0.0060 | 2,301 ms, **empty title** |
| `gpt-6-luna` (strict, SDK default) | **400 invalid_json_schema** (`subjectRef` not required) | **400 invalid_json_schema** (`documentAsk` not required) | 851 ms, $0.00001 |
| `gpt-6-luna` (`strictJsonSchema: false`) | content right, **app parse fails** (`subjectRef: "user"`) | 1,401 ms, 1,906 / ~86, $0.00023 | 818 ms, $0.00001 |
| `claude-haiku-5-5` | 3,355 ms, 2,327 / ~557, $0.00051, **parse OK** | 1,748 ms, 3,122 / ~120, $0.00037 | 1,108 ms, $0.000014 |

Output quality, one round each (not a scored eval):

- Chat memory, Haiku 5.5: 5 propositions. `employer = Brightwave Robotics` as `user_correction`, `volatile`; Priya as `relationship:user` with `{role: "manager", organization: "Brightwave Robotics"}`; `pref:email_tone`; `home_city = Lisbon`; Meera as sister. It skipped the "about 40 people" count and the weather. Luna (non-strict) found the same 5 facts but put `subjectRef` on user propositions.
- Triage, payment failure that pauses deployments in 48 h: Flash-Lite 2.5 and Haiku said `urgent`; Gemini 3.8 Flash, Hydrogen, and Luna said `action`. Which label the triage theory wants is a deck question, not a probe question.
- Titles: all sensible except Hydrogen (empty).

## 6. Cost at current volume

The repo holds no production volume, and this research did not query production. The estimate uses ADR-0051's 100 emails a day and assumes 100 documents a day for fact extraction, 20 chat replies a day (follow-ups), and 5 finished threads a day (title, memory). Per-call costs are from section 5; the document call assumes ~3.5k input tokens on Gemini (×1.6 on Haiku) and 150 output tokens.

| Work, per month | Flash-Lite 2.5 | Haiku 5.5 | GPT-6 Luna |
| --- | --- | --- | --- |
| Triage, 3,000 calls (hedge draws not counted) | $0.61 | $1.12 | $0.70 |
| Document facts, 3,000 calls | $1.23 | $1.91 | $1.28 |
| Chat memory, 150 calls | fails today | $0.08 | — |
| Follow-ups 600 + titles 150 + rest | ~$0.04 | ~$0.07 | ~$0.05 |
| **Total** | **~$1.9** | **~$3.2** | **~$2.0** |

So the move costs about **+$1.3 a month** at this volume, and it stays under $5 a month at 3x the volume. Check the real numbers with `api_call_log` grouped by `name` (`triage.classify`, `memory.extract`, `chat-memory.extract`, `chat.follow-ups`, `chat.thread-title`) before and after.

## 7. Recommendation

1. **Primary leg: `anthropicLeg("claude-haiku-5-5")`, reasoning `none`.** It is the only candidate that serves every current caller with no schema change, its extraction output on the probe was correct, it is already the chat, boss, and compactor model (one price row, one vendor relation, known behavior), and its cost delta is about a dollar a month.
2. **Fallback leg: `openAiLeg("gpt-6-luna")`, reasoning `none`, with `providerOptions: { openai: { strictJsonSchema: false } }` on the route.** Same list rate, another vendor, 0.85 to 1.4 s, `none` is supported. The fallback must accept the same schemas, because a 400 never switches legs; Gemini 3.8 Flash does not (chat memory) and doubles its price on 2027-01-01. Two conditions: (a) the schema fix must make the `subjectRef` rule visible to the model (for example `subjectRef: string | null`, required, with the rule in its description), or Luna output fails the parse; (b) non-strict means the OpenAI leg is not grammar-constrained, so the app-side Zod parse is the only check, as it is for Haiku's `json` tool path today.
3. **Do not split the route now.** Every caller is background except the failed-write judge, and Haiku answers that in 1 to 2 s. A split pays off only if a model is found that is clearly better for short text and cannot do the extraction schemas; no candidate here is. Revisit if triage volume grows by 10x or more (then per-token price matters), or if Google gets a Flash-Lite model onto Unified Billing that accepts the extraction schemas.
4. **Fix the chat memory schema regardless of the model.** With the current schema, no Gemini model can be a leg (section 4). The fix in progress elsewhere should keep `max(20)` and the cross-field rule in the app parse, not in the wire schema.

Residual risks of the recommendation:

- Haiku 5.5 can return `stop_reason: "refusal"` from its safety classifiers, with no server-side fallback (`claude-haiku-default-model.md`). Triage reads phishing and security mail. A refusal is a successful response, so `withFallback` does not switch; the object parse fails and the caller's own failure path runs. Not seen in this probe.
- Haiku ignores `temperature`. Follow-ups (0.4) and titles (0.3) lose their small variation.
- Haiku's tokenizer makes "same list price" about 1.6x more expensive on input; section 6 already counts this.
- Triage on Haiku is about 1 s slower than on Flash-Lite 2.5 (median 1.7 s against 0.8 s). The hedge at 2.5 s still covers the median. Hedge draws would rise if the tail grows; watch `requestMeta.hedge = true` counts.

## 8. Evals that would confirm it

List only; none were run (another agent is editing `packages/assistant/evals/`).

- `harness-cited-write` (`packages/assistant/evals/harness-cited-write.eval.ts`): runs the production chat extractor on `route("cheap")`. Run it after the schema fix on the current route (to get a baseline that works on at least one leg), then with `_setRouteOverrideForTests(["cheap"], probeRoute(anthropicLeg("claude-haiku-5-5"), "none"))` and the same for the Luna non-strict leg. `pnpm --filter @alfred/assistant exec evalite run harness-cited-write`.
- `triage-deck` (the ADR-0121 deck, `triage-deck.eval.ts` plus `triage-deck/` fixtures): it is in `.worktrees/evals-ci/packages/assistant/evals/` and in older trees, but **not** in the current private `packages/assistant/evals` checkout. Port it before the triage leg changes; triage is the highest-volume caller and the payment-failure split in section 5 shows the models disagree.
- `voice-ai-tells` (same worktree copy): covers voice rules that titles, follow-ups, and alert copy must keep.
- No eval covers document fact extraction (`memory.extract`), cold start, or skill distill. `smoke-extract.ts`, `smoke-cold-start.ts`, and `smoke-learn-skill.ts` under `apps/server/src/scripts/smokes/` are the nearest live checks.

## 9. Open questions for the owner

1. Haiku 5.5 primary with a Luna non-strict fallback, or Luna primary (cheaper tokenizer, faster, but needs the schema fix before it can parse chat memory)?
2. Is a ~1 s slower triage pass acceptable, given the hedge at 2.5 s?
3. Should the `cheap` route carry `strictJsonSchema: false` for OpenAI, or should the schemas move to strict-safe shapes (all required, nullable, no records) so the OpenAI leg is grammar-constrained?
4. Should someone ask Cloudflare to add `gemini-3.5-flash-lite` to Unified Billing, or is a Google leg not wanted on this route any more?
5. Should the `triage-deck` eval come back into the private evals repo before this change?
