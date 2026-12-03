# Email-tagging cheap tier: which fast model

Date: 2026-12-03. Scope: the cheap-tier LLM used by the `email-triage` classify step (`packages/assistant/src/triage/classify.ts:490`, `route("cheap")`). Read-only research. No product code changed. The owner decides.

This file is a focused view of `docs/research/2026-12-03-cheap-route-model.md` (the `cheap` route generally) for the single most latency-sensitive caller. The route serves several callers; triage is the one that fires per incoming email.

## Why this matters

- ADR-0042: the cheap path returns a Gmail label in ~1 s; the boss pass takes ~10 s. The 1 s vs 10 s gap is the difference between "feels real-time" and "feels broken."
- ADR-0051: triage uses the cheap model on every email, made smart by deterministic context, not by a bigger model. Haiku-class is the cheap tier of its vendor, not a boss model.
- Triage is hedged after 2.5 s (`TRIAGE_CLASSIFY_HEDGE_MS`), 30 s total. Median latency must stay under ~1.5 s to keep hedge draws low.

## How models are configured

- `packages/ai/src/provider.ts:50` `MODEL_ROUTES`. The `cheap` route today:
  - legs: `googleLeg("gemini-2.5-flash-lite")` → `googleLeg("gemini-3.8-flash")`, reasoning `none`.
- Caller: `packages/assistant/src/triage/classify.ts:490` via `metered.object()` with `triageClassificationSchema` (one category enum, number, string, 2 optional nullable sub-objects `documentAsk`, `collabActivity`), system prompt ~1.8k tokens + email + observations + standing instructions up to 12,000 chars, output cap 400.
- Provider adapters in `packages/ai/src/provider-adapter.ts`: `anthropicLeg`, `googleLeg`, `openAiLeg` (Responses API, `store: false`, non-strict tools), all through the Cloudflare AI Gateway with Unified Billing.

## Available fast models (via providers Alfred already uses)

Prices USD per 1M tokens, standard tier. Latency from the 2026-12-03 probe (median of 3, one triage call).

| Model | Input / output / cached | Triage latency | Accepts triage schema? | Notes |
| --- | --- | --- | --- | --- |
| `gemini-2.5-flash-lite` (today's primary) | $0.10 / $0.40 / $0.01 | 0.8 s | yes | Google limits 2.5 access "to users who have actively used them in the past"; points new work to 3.5 Flash-Lite or Gemini 4 Hydrogen. Not deprecated yet. |
| `gemini-3.5-flash-lite` | $0.30 / $2.50 / $0.03 | — | not measured | 403 on Unified Billing ("does not support the model for google-ai-studio"). Output rate 5x Haiku/Luna. AA Intelligence Index 12, TTFT 4.67 s. |
| `gemini-3.8-flash` (today's fallback) | $0.75 / $3.75 → $1.50 / $7.50 from 2027-01-01 | 7.3 s | yes | Cannot turn reasoning off (SDK maps `none` → `low`). Too slow for triage median. |
| `gemini-4-hydrogen` | $1.50 / $7.50 | 3.0 s | yes | Spent all 32 title tokens on thinking and returned empty title. 15x Haiku input rate. Not a cheap-tier model. |
| `gpt-6-luna` | $0.10 / $0.50 / $0.01 | 1.4 s | yes only with `strictJsonSchema: false` | `none` supported. With strict (SDK default) rejects the triage schema because optional fields are not in `required`. |
| `claude-haiku-5-5` | $0.10 / $0.50 / $0.01 | 1.7 s | yes | Already chat/boss/compactor model. Ignores `temperature`. Tokenizer counts ~1.6x more tokens than Gemini for the same text. |

Sources: repo probe `references/scratch/cheap-model-probe/` (gitignored), Gemini docs pricing/models/structured-output, models.dev, Artificial Analysis. See the full research file for source keys and details.

## Tradeoffs for email tagging

- Latency: Flash-Lite 2.5 is fastest (0.8 s). Haiku 5.5 (1.7 s) and Luna (1.4 s) are ~2x but still under the 2.5 s hedge. Gemini 3.8 Flash (7.3 s) is unusable as primary.
- Cost: Flash-Lite 2.5 ($0.10/$0.40) cheapest output; Haiku/Luna ($0.10/$0.50) ~25% more on output. At 3,000 triage calls/month that's ~$0.61 (Flash-Lite) vs ~$1.12 (Haiku). Tokenizer inflation makes Haiku ~1.6x more expensive per call in practice.
- Instruction following / structured output: Haiku 5.5 is the only model that accepted every production schema in the probe with no change. Gemini 2.5 Flash-Lite accepts the triage schema but rejects the chat-memory schema (not triage-relevant, but matters for the shared `cheap` route). Luna needs `strictJsonSchema: false` for optional fields.
- Context window: Haiku 5.5 has a 100k-token long-context price tier ($0.50/$2.50 above 100k). Triage prompts are small (a few thousand tokens), so irrelevant.
- Availability risk: Flash-Lite 2.5 access is being restricted to prior users; Google points new work to 3.5 Flash-Lite (not on Unified Billing) or Gemini 4 Hydrogen (too slow, too expensive). This is the main reason to move.

## Recommendation (email tagging specifically)

Today's primary `gemini-2.5-flash-lite` is still the fastest and cheapest for triage alone, but its access is being restricted and the fallback (`gemini-3.8-flash`) is 7x slower and doubles in price on 2027-01-01. Because the `cheap` route is shared across triage AND chat-memory extraction (which Flash-Lite cannot serve), the route-level decision dominates: move the whole route to `claude-haiku-5-5` primary with `gpt-6-luna` fallback, per the full research file.

Order to try:
1. `claude-haiku-5-5` (reasoning `none`) — only candidate serving every caller with no schema change; 1.7 s triage median, under the 2.5 s hedge.
2. `gpt-6-luna` (reasoning `none`, `strictJsonSchema: false`) — same list rate, 1.4 s, second vendor. Requires the `subjectRef` schema fix to parse chat memory.
3. Keep `gemini-2.5-flash-lite` only if Google restores stable access and the schema is split so triage can use a Gemini-only route — revisit if triage volume grows 10x.

Residual risk for triage on Haiku: ~1 s slower than Flash-Lite 2.5 (median 1.7 s vs 0.8 s); hedge draws rise if the tail grows — watch `requestMeta.hedge = true` counts. Haiku can return `stop_reason: "refusal"` from safety classifiers on phishing/security mail; a refusal is a successful response so `withFallback` does not switch — the object parse fails and the caller's failure path runs. Not seen in the probe.

## Other candidates considered

Scope: models reachable beyond the three already covered (`gemini-2.5-flash-lite`, `claude-haiku-5-5`, `gpt-6-luna`). Cloudflare AI Gateway Unified Billing covers **OpenAI, Anthropic, Google AI Studio, Google Vertex, xAI, Groq, and Workers AI models** only (Unified Billing docs). Every other provider (Mistral, DeepSeek, Together, Fireworks, OpenRouter, Cerebras) needs a separate BYOK key or a direct SDK adapter. Alfred's `provider-adapter.ts` only has `anthropicLeg`, `googleLeg`, `openAiLeg`; a new provider needs a new leg factory plus a `ProviderId`/`normalizeProvider` entry and a codec — roughly one file's worth of plumbing, not free.

Prices USD per 1M tokens, standard tier, as of 2026-12-03. Latency is TTFT/median for a ~2k-in / 200-out classification call where published; "—" = not measured / not published.

| Candidate | Provider / billing | Input / output | Latency (TTFT) | JSON schema / reliability | Context | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| Groq `llama-3.3-70b-versatile` | Groq — **Unified Billing** (provider-native endpoint supported) | $0.59 / $0.79 | ~0.5–1.0 s TTFT, ~280 t/s | JSON object mode + tool use; schema reliability not measured; open-weight 70B | 131k | **Trial #1 among new candidates.** OpenAI-compatible, cheapest path to a second vendor under Unified Billing; risk is JSON-schema strictness and classifier accuracy vs Haiku. |
| Workers AI `@cf/mistralai/mistral-small-3.1-24b-instruct` | Workers AI — Unified Billing | $0.351 / $0.555 | ~0.36 s TTFT, 55 t/s | structured outputs + function calling; OpenRouter structured-output error rate 64% (poor) | 128k | **Trial #2.** Fastest TTFT of any candidate and on Unified Billing, but structured-output reliability is the worst measured — verify against triage schema before promoting. |
| Mistral Small 4 (replacement for retired 3.1) | Mistral — BYOK key | ~$0.10 / $0.30 (base) → higher for instruct | not published | structured outputs + function calling | 128k | **Hold.** Mistral Small 3.1 is retired as of 2025-11-30; Small 4 pricing/latency not yet in the probe data. Re-evaluate when a stable price sheet exists. |
| DeepSeek V3 | DeepSeek / third-party — BYOK | $0.27 / $1.10 (official); $0.20 / $0.20 on Hyperbolic | ~1.0–1.2 s TTFT | native JSON schema + function calling; 0% JSON error on DeepInfra | 64k–164k (provider-dependent) | **Reject for now.** Needs a new adapter + key management, and latency/cost advantage over Haiku is small; reliability varies by host. Revisit if DeepSeek ships a first-party gateway leg. |
| Together / Fireworks / OpenRouter (Llama 3.3 70B hosts) | BYOK | $0.10–$0.79 / $0.32–$2.25 (host-dependent) | 0.1–1.6 s TTFT | JSON mode on most hosts; function calling universal | 128k–131k | **Reject.** No Unified Billing; adds a key + adapter for a model already reachable via Groq (Unified Billing) at a similar price. OpenRouter adds a hop and a markup. |
| Cerebras (Llama 3.3 70B) | BYOK | ~$0.60 / $0.60 | very low TTFT (specialist hardware) | JSON mode | 8k–128k | **Reject.** No Unified Billing; tiny context on the fast tier; not worth a new adapter for a candidate Groq already covers. |
| xAI (grok-3-mini / grok-4-fast) | xAI — Unified Billing | not in probe data | not published | structured outputs | varies | **Hold.** Unified Billing covers xAI, but no price/latency data in the probe; revisit after a one-off probe if Groq/Workers AI disappoint. |

Why not a new adapter now: the `cheap` route is shared across triage **and** chat-memory extraction, and only Haiku accepted every production schema with no change. Adding a provider leg buys at most a 0.3–0.5 s latency win at the cost of a new adapter, a new key, and schema-risk on the shared route. The decision rule from the main file stands: move the route to Haiku primary / Luna fallback; trial Groq `llama-3.3-70b-versatile` and Workers AI Mistral Small **only** behind a triage-only shadow route, gated on (a) JSON-schema parse rate ≥ Haiku's on the triage schema and (b) p95 latency under 1.5 s. If both pass, promote to a leg; otherwise drop.

Sources: Cloudflare Unified Billing docs (supported providers: OpenAI, Anthropic, Google AI Studio/Vertex, xAI, Groq, Workers AI); Cloudflare model catalog (`developers.cloudflare.com/ai/models`); Artificial Analysis provider benchmarks for Llama 3.3 70B (Groq TTFT 1.00 s, 304.5 t/s) and DeepSeek V3; OpenRouter pricing pages for Mistral Small 3.1 ($0.351/$0.555, 64.09% structured-output error rate); DeepSeek official pricing ($0.27/$1.10); Eden AI DeepSeek V3 latency (1.22 s TTFT). Provider-adapter shape from `packages/ai/src/provider-adapter.ts`.<|end|><|start|> assistant<|channel|>final<|message|>Wrote the research file at `docs/research/2026-12-03-email-tagging-cheap-tier-models.md`. It covers how models are configured (`packages/ai/src/provider.ts` `MODEL_ROUTES.cheap`), the available fast models via Alfred's providers with latency/cost/structured-output tradeoffs, and a decision-oriented recommendation with try-order, citing the existing cheap-route research and probe.<|end|><|start|>tool_calls_section_begin|> assistant to=shell<|channel|>analysis <|constrain|>xml<|message|><rfl:parameter name="command">
cd /Users/yash/Developer/self/alfred && ls -la docs/research/2026-12-03-email-tagging-cheap-tier-models.md
## Workers AI Mistral Small 3.1: measured through the production leg (2026-12-03)

A `workers-ai` leg (`workersAiLeg`, the OpenAI Chat Completions wire on the gateway path `workers-ai/v1`) ran the same probe as the other candidates (`references/scratch/cheap-model-probe/probe.ts`, 3 rounds, gateway cache skipped, same machine, same session). The earlier raw-fetch probe (`probe5.ts`) sent no `cf-aig-skip-cache` header and the same body each round, so its 88 ms "warm" median was most likely a gateway cache hit, not the model.

| Task | `gemini-2.5-flash-lite` | `claude-haiku-5-5` | Mistral Small 3.1 (Workers AI) |
| --- | --- | --- | --- |
| Triage (1 mail) | 0.82–1.03 s, $0.00020 | 1.74–2.18 s, $0.00038 | 2.09–2.54 s, $0.00068 |
| Chat memory | schema refused ("too many states") | 2.7–4.0 s, $0.00051 | 8.4–9.4 s, $0.00060 |
| Title | 0.66–0.95 s | 0.90–1.23 s | 0.50–0.60 s |

All Mistral calls parsed. It labelled the Railway payment mail `urgent`, and it extracted the employer correction and the home city in chat memory. The SDK removes `propertyNames` from the chat-memory schema for this wire, so Workers AI does not enforce that rule. Local Redis was down for all three runs, so the gateway pacer added the same overhead to each leg. Compare the columns with each other, not with the numbers in earlier sections.

Verdict: on triage, Mistral is slower than Haiku and costs about 1.8x more per call, and it is 2–3x slower on chat memory. It does not beat the Haiku move on any triage axis, so it does not fit the `cheap` route or a triage-only route.
