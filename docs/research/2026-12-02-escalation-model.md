# Escalation target: Claude Opus 5.5 vs GPT-6.2 Sol (Sonnet 5.5 as baseline)

Date: 2026-12-02. Scope: the `escalation` step in [harness.md §3.7](../theory/harness.md). Read-only research. No code was changed.

Status: research input. The owner read it on 2026-12-02 and chose **GPT-6.2 Sol**, not the Opus recommendation of section 5: the price is half, and Sol leads at `high` on the aggregate index and on tool workflows. The owner expects a prompt change to cover the writing gap. The omission risk that section 2 names is held by a completeness eval case ([harness.md §1](../theory/harness.md)). harness.md §3.7 records the decision.

Source keys (each number in this file has one of these keys):

| Key | Source | Read on |
| --- | --- | --- |
| [A-price] | Anthropic pricing, https://platform.claude.com/docs/en/about-claude/pricing | 2026-12-02 |
| [A-models] | Anthropic models overview, https://platform.claude.com/docs/en/about-claude/models/overview | 2026-12-02 |
| [A-effort] | Anthropic effort docs, https://platform.claude.com/docs/en/build-with-claude/effort | 2026-12-02 |
| [O-model] | OpenAI model page, https://developers.openai.com/api/docs/models/gpt-6.2-sol | 2026-12-02 |
| [O-price] | OpenAI pricing, https://developers.openai.com/api/docs/pricing | 2026-12-02 |
| [O-reason] | OpenAI reasoning guide, https://developers.openai.com/api/docs/guides/reasoning | 2026-12-02 |
| [SDK-a] | `@ai-sdk/anthropic` 4.0.99 (installed) and 4.0.113 (npm latest), `dist/index.d.ts` and `dist/index.js` | 2026-12-02 |
| [SDK-o] | `@ai-sdk/openai` 4.0.111 (installed), 4.0.119, 4.0.120, and 4.0.127 (npm latest) | 2026-12-02 |
| [MD] | models.dev catalog, https://models.dev/api.json (the source of `db:sync-prices`) | 2026-12-02 |
| [CF] | Cloudflare model page, https://developers.cloudflare.com/ai/models/openai/gpt-6.2-sol/ and Unified Billing docs, https://developers.cloudflare.com/ai-gateway/features/unified-billing/ | 2026-12-02 |
| [AA-cmp] | Artificial Analysis, Sol vs Opus, https://artificialanalysis.ai/models/comparisons/gpt-6-2-sol-vs-claude-opus-5-5 (Intelligence Index v5.0.2) | 2026-12-02 |
| [AA-cmp2] | Artificial Analysis, Sol vs Sonnet, https://artificialanalysis.ai/models/comparisons/claude-sonnet-5-5-vs-gpt-6-2-sol | 2026-12-02 |
| [AA-art] | Artificial Analysis launch article for GPT-6.2, https://artificialanalysis.ai/articles/openai-has-the-2-model-in-the-intelligence-index-with-the-release-of-gpt-6-2-astra-and-gpt-6-2-sol | published 2026-11-17 |
| [AA-hall] | AA-Omniscience v1.1 hallucination rate, relayed by https://phaseo.app/benchmarks/aa-omniscience-v1-1-hallucination-rate (AA data, 2026-11-30) and https://atlas.village.dev/benchmarks/aa-omniscience-v1-1-hallucination-rate-artificial-analysis (AA snapshot 2026-12-01) | 2026-12-02 |
| [Vals] | Vals AI numbers as relayed by https://www.datastudios.org/post/gpt-6-2-sol-vs-claude-opus-5-5-comparison (not read at vals.ai directly) | published 2026-11-20 |
| [TNS] | The New Stack hands-on test, https://thenewstack.io/gpt-6-2-sol-vs-claude-opus-5-5/ (n=1 per test, default effort) | published 2026-11-21 |
| [REPO] | This repo at `main` 4bd2e5780 | 2026-12-02 |

## 1. Model IDs and SDK availability

| | Claude Opus 5.5 | GPT-6.2 Sol | Claude Sonnet 5.5 (baseline) |
| --- | --- | --- | --- |
| API model ID | `claude-opus-5-5` [A-models] | `gpt-6.2-sol` (with a dot, not `gpt-6-2-sol`) [O-model] | `claude-sonnet-5-5` [A-models] |
| Released | 2026-09-22 [MD] | 2026-11-17 [MD], [AA-art] | 2026-09-28 [MD] |
| Retirement | not sooner than 2027-09-22 [A-models] | not published | not sooner than 2027-09-28 [A-models] |
| In installed AI SDK provider | yes, `@ai-sdk/anthropic` 4.0.99 [SDK-a] | **no**: `@ai-sdk/openai` 4.0.111 lists `gpt-6.1-sol`, not `gpt-6.2-sol` [SDK-o] | yes, 4.0.99 [SDK-a] |
| First SDK version with the ID | already present | `@ai-sdk/openai` **4.0.120** (published 2026-11-17); 4.0.119 does not have it [SDK-o] | already present |
| Cloudflare AI Gateway | used today for Anthropic legs [REPO] | listed as `openai/gpt-6.2-sol`, Unified Billing, ZDR [CF]. But the repo recorded a **401 from the gateway on 2026-11-18** (`packages/assistant/evals/code-mode-paired.eval.ts:118`) [REPO]. Not re-probed. | same as Opus |
| Endpoint | Messages API | Responses API (Chat Completions does not do function calling for some GPT-6 models) [O-reason] | Messages API |

The SDK capability rows [SDK-a], [SDK-o]: Opus 5.5 has adaptive thinking that cannot be disabled, efforts `low…max`, `forcedToolUse: false`. Sol 6.2 has efforts `low…max` (no `none`), `temperature: false`, `flexProcessing: false`. Sonnet 5.5 has adaptive and `between_tools` thinking and `forcedToolUse: false`.

## 2. Comparison table

All prices are USD per 1M tokens, standard tier, global routing.

| | Claude Opus 5.5 | GPT-6.2 Sol | Claude Sonnet 5.5 (baseline) |
| --- | --- | --- | --- |
| Input | $4 [A-price] | $2 [O-price] | $2 [A-price] |
| Output (reasoning billed here) | $20 [A-price] | $10 [O-price] | $10 [A-price] |
| Cache read | $0.20 (0.05x) [A-price] | $0.10 [O-price] | $0.10 (0.05x) [A-price] |
| Cache write | $5 (5 min), $8 (1 h) [A-price] | $2.50 (30 min), $5 (12 h) [O-price] | $2.50 (5 min), $4 (1 h) [A-price] |
| Long-context tier | none: flat to 1M [A-price] | above 272K input: input and cache rates 2x, output 1.5x, for the whole request [O-model]. Cloudflare lists $3 input / $15 output for long context, which differs from OpenAI's $4 [CF] | none: flat to 1M [A-price] |
| Batch | $2 / $10 (50% off) [A-price] | $1 / $5 (50% off) [O-price]; background 2 h window -30%, 8 h window -40% [O-price] | $1 / $5 [A-price] |
| Fast mode | $8 / $40 [A-price] | $4 / $20 [O-price] | not offered [A-price] |
| Data residency | 1.1x for `inference_geo: "us"` [A-price] | +10% regional [O-price] | 1.1x [A-price] |
| Gateway fee | Cloudflare Unified Billing: +5% on credit purchases, provider rates passed through [CF] | same | same |
| Context window | 1M [A-models] | 1,050,000 total, **922,000 max input** [O-model] | 1M [A-models] |
| Max output | 128K (300K on Batch with beta header) [A-models] | 128K [O-model] | 128K [A-models] |
| Knowledge cutoff | Jun 2026 [A-models] | 2026-06-01 [O-model] | Jun 2026 [A-models] |
| Effort levels | low, medium, high, xhigh, max; **default medium** [A-effort] | low, medium, high, xhigh, max; `none` returns 400 [O-model], [O-reason]. Default for 6.2 not stated (6.1 Sol defaults to medium) [O-reason] | low…max; default high [A-effort] |
| Thinking off? | no: `thinking: disabled` returns 400 at every effort [A-effort] | no `none` [O-model] | `between_tools` at low/medium/high only [A-effort] |
| Reasoning billing | thinking counts as output and toward `max_tokens` [A-effort] | reasoning tokens billed as output, shown in `output_tokens_details.reasoning_tokens` [O-reason] | as Opus [A-effort] |
| Tokenizer note | Claude 4.7+ tokenizer makes ~30% more tokens for the same text than older Claude models [A-price]. Not compared with OpenAI's tokenizer. | — | same as Opus |
| **Intelligence (AA, by effort)** | | | |
| AA Intelligence Index @high / @xhigh / @max | 52 / 58 / 59 [AA-cmp] | 55 / 56 / 57 [AA-cmp] | 41 / 50 / 55 [AA-cmp2] |
| AA-Briefcase v1.1 (agentic knowledge-work deliverables, Elo) @high / @max | 1681 / 1796 [AA-cmp] | 1540 / 1611 [AA-cmp] | 1633 / 1812 [AA-cmp2] |
| AutomationBench-AA (multi-step tool workflows) @high / @max | 63.2% / 69.5% [AA-cmp] | 69.9% / 71.3% [AA-cmp] | 59.4% / 71.8% [AA-cmp2] |
| GDP.pdf (professional document reasoning) @high / @max | 28.8% / 26.2% [AA-cmp] | 28.8% / 30.0% [AA-cmp] | 25.2% / 25.8% [AA-cmp2] |
| AA-Omniscience v1.1 index (knowledge with a penalty for guessing) @high / @max | 42 / 48 [AA-cmp] | 38 / 40 [AA-cmp] | 19 / 30 [AA-cmp2] |
| AA-Omniscience hallucination rate (lower is better), best config | 50.3% (max) [AA-hall] | 55.4% (max) [AA-hall], [AA-art] | 43.3% (max) [AA-hall] |
| Omission of key facts | — | AA: 14-point drop on SWE-Atlas-QnA-AA vs 6.1 Sol; "more likely … to omit key facts" [AA-art] | — |
| Vals Index (max) | 70.14% [Vals] | 66.06% [Vals] | not collected |
| Hands-on, 3 tests, default effort | 359/359 points, $2.79, 586 s [TNS] | 355/359 (missed one owed credit in a month-end close), $0.51, 290 s [TNS] | not tested |
| **Cost and speed (AA)** | | | |
| AA cost per index task @high | $3.46 [AA-cmp] | $0.56 [AA-cmp] | $1.64 [AA-cmp2] |
| Output tokens vs Sol at same effort (derived: cost ratio ÷ list-price ratio, @high) | ≈3.1x | 1x | ≈2.9x |
| Output speed @high | 105 tok/s [AA-cmp] | 62 tok/s [AA-cmp] | 135 tok/s [AA-cmp2] |
| Time to first answer token @high | 22.7 s [AA-cmp] | 14.5 s [AA-cmp] | 10.6 s [AA-cmp2] |
| End-to-end, single request @high | 99 s [AA-cmp] | 72 s [AA-cmp] | 46 s [AA-cmp2] |

How to read the intelligence rows for this job:

- **At `high` effort, Sol leads the aggregate index (55 vs 52) and tool-workflow automation (69.9% vs 63.2%).** Opus passes Sol only at `xhigh` and `max`, where AA's cost per task is 9–10x Sol's [AA-cmp].
- **For owner-facing deliverables and factual care, Opus leads at every effort.** AA-Briefcase is +141 Elo at `high`. AA-Omniscience is 42 vs 38, and the hallucination rate is 50% vs 55% [AA-cmp], [AA-hall]. AA also reports that Sol 6.2 omits key facts more often than 6.1 [AA-art]. The one miss in [TNS] was also an omission: a credit owed and never issued. Of the escalation triggers in §3.7, prose that the owner reads and the step before the first own-store write are the cases where a confident wrong fact or a dropped fact costs the most.
- Both models hallucinate often on AA-Omniscience (50–55%). The harness's Gather rule (each cited span is checked in code) is still needed whatever the target.
- Sonnet 5.5 at `max` has the best Briefcase score (1812) and hallucination rate (43%), but its cost per task at `max` is $10.02, which is the same as Opus at `max` [AA-cmp2]. At `high` it trails both candidates on the index (41).

## 3. Worked cost estimate

Step shape (from the task): 30,000 input tokens. Half are cache hits (15,000). The other half (15,000) is billed either as plain input (low end) or as a cache write (high end: 5-minute write on Anthropic, 30-minute write on OpenAI). There are 3,000 visible output tokens plus reasoning at `high`. The prompt stays under 272K, so no long-context tier applies.

Reasoning tokens for one step are not published for either model. There are three scenarios:

- **A, equal reasoning**: 4,000 reasoning tokens for every model. This shows the pure list-price gap.
- **B, central (recommended for planning)**: Sol 4,000. Opus and Sonnet 12,000. This is the ≈3x output-volume ratio that AA's cost per task at `high` implies (derived in §2).
- **C, heavy**: Sol 10,000. Opus and Sonnet 30,000.

Formula: `15k × cache_read + 15k × (input | cache_write) + (3k + reasoning) × output`. All rates are from §2.

| Scenario | Claude Opus 5.5 / step | GPT-6.2 Sol / step | Claude Sonnet 5.5 / step | (Haiku 5.5 today, for scale) |
| --- | --- | --- | --- | --- |
| A, equal 4k | $0.203 – $0.218 | $0.102 – $0.109 | $0.102 – $0.109 | $0.005 |
| **B, central** | **$0.363 – $0.378** | **$0.102 – $0.109** | **$0.182 – $0.189** | $0.005 |
| C, heavy | $0.723 – $0.738 | $0.162 – $0.169 | $0.362 – $0.369 | $0.008 |

Per 100 escalated steps a month. Use the high end and add the 5% Unified Billing credit fee [CF]:

| Scenario | Opus 5.5 | GPT-6.2 Sol | Sonnet 5.5 |
| --- | --- | --- | --- |
| A, equal 4k | $22.89 | $11.45 | $11.45 |
| **B, central** | **$39.69** | **$11.45** | **$19.84** |
| C, heavy | $77.49 | $17.75 | $38.74 |

Worked line, Opus scenario B, high end: 15,000 × $0.20 + 15,000 × $5 + 15,000 × $20, all per 1M = $0.003 + $0.075 + $0.300 = $0.378.

Most of the cost is output. Reasoning and output are 80–95% of each Opus step, so the effort level and the length of the draft drive the bill. The cache-hit share has little effect. One step on Opus costs ≈70x one Haiku step, and one step on Sol costs ≈20x.

## 4. Repo state and what an `escalation` route needs

What is known today [REPO]:

- `packages/ai/src/provider.ts`: `MODEL_ROUTES` has `boss`, `subAgent`, `cheap`, `webSearch`, `compactor`, `compactorFallback`, `standard`, `deep`. No route uses Opus 5.5, Sonnet 5.5, or any Sol model. `anthropicLeg` and `openAiLeg` take only the model-ID literals of the installed SDK (`KnownModelId`, `provider-adapter.ts:27-33`), so an unknown ID fails to compile.
- `packages/ai/src/metering/prices.ts`: `FALLBACK_CONTEXT_WINDOWS` knows `claude-opus-4-8`, `claude-sonnet-4-6`, `claude-haiku-5-5`, `gpt-6-luna`, and the Gemini models. It does **not** know `claude-opus-5-5`, `claude-sonnet-5-5`, or `gpt-6.2-sol`.
- `packages/db/src/model-prices-sync.ts`: prices come from models.dev for `anthropic` and `openai`. models.dev lists all three models today with the vendor rates. It also lists Sol's 272K tier as `tiers[{size: 272000}]`, which the sync already parses [MD]. No `STATIC_PRICES` row is needed. The 1 h Anthropic write is derived as 2x input, which gives $8 for Opus and matches [A-price]. The OpenAI 12 h write ($5) is not stored. The metering reads the 5-minute or 30-minute write rate.

What a route would need (a description, not a design decision):

1. **Opus 5.5 target**: add a route `escalation: { legs: [() => anthropicLeg("claude-opus-5-5"), …fallback], reasoning: "high" }`. Set `high` explicitly, because the Opus 5.5 API default is `medium` [A-effort]. The installed SDK accepts the ID, and the gateway already serves Anthropic. A caller must never override with `reasoning: "none"`, because thinking cannot be disabled on Opus 5.5 (400) [A-effort], and `reasoningMiddleware` lets an explicit caller value win (`provider-adapter.ts:314-321`).
2. **Sol target**: first bump `@ai-sdk/openai` from 4.0.111 to ≥ 4.0.120 (4.0.127 is latest) [SDK-o]. That means changing the catalog pin and the `minimumReleaseAgeExclude` entry in `pnpm-workspace.yaml`, then running the repo's provider-upgrade checks. Then re-probe the gateway, because of the 401 recorded on 2026-11-18. `packages/ai/src/scripts/smoke-openai-models.ts` is the existing probe. Sol rejects `none` as well [O-model]. `store: false` is already set on every OpenAI leg. From 6.2 on, a reasoning item is dropped on any prefix change or `safety_identifier` change [O-reason].
3. **Both**: add a `FALLBACK_CONTEXT_WINDOWS` entry (Opus and Sonnet 1,000,000; Sol 1,050,000, to match the `gpt-6-luna` convention), run `db:sync-prices` so that `assertLegPriced` passes at boot, and pick a fallback leg. A cross-provider pair (Opus → Sol or Sol → Opus) is possible, because both bill from the same gateway credit pool.
4. **Side note found during research**: models.dev reports `limit.context` = 1,050,000 but `limit.input` = 922,000 for OpenAI GPT-6 models [MD], [O-model]. The sync stores `limit.context`, so compaction (ADR-0035) reads a window 128K larger than the real input limit for `gpt-6-luna` today. This does not matter for a 30K escalation step, but it is a latent fault for long `subAgent` transcripts.

## 5. Recommendation

**Use Claude Opus 5.5 at `high` as the escalation target, and GPT-6.2 Sol as its fallback leg.** Set the monthly cap from scenario B: about $40 per 100 steps.

Reasons:

- The escalation points are the places where Alfred writes prose that the owner reads or commits a first proposal or write. Opus leads on the measures that fit those points: professional deliverables (AA-Briefcase +141 Elo at `high`), knowledge with a guessing penalty (AA-Omniscience 42 vs 38), and hallucination (50% vs 55%). Sol has a documented tendency to omit key facts [AA-art], and its one miss in [TNS] was an omission.
- The money gap is real in ratio (≈3.5x per step in scenario B) but small in absolute terms for one user: about $28 more per 100 steps per month.
- Opus works today with no dependency bump and through a gateway path that Alfred already uses. Sol needs an SDK bump and a gateway re-probe after a recorded 401.
- Sol as the fallback gives a cross-provider leg at a lower cost. Its higher tool-workflow score (AutomationBench) also suits the "after a failed check or loop" trigger if the owner later splits the triggers.

When to choose Sol instead: the owner's cap for §9 is below about $20 per 100 steps, or most escalations turn out to be tool-heavy recovery (failed check or loop) and not prose. At `high` effort, Sol is better on the aggregate index and on automation, and it is ≈3.5x cheaper and faster to the first token.

Before the owner settles this, run a small paired eval on real escalation steps (briefing prose, a draft in the owner's voice, and a pre-write check). Score omissions and unsupported claims, and record the cost from the metering columns. AA and TNS measure other workloads.

## 6. Unknown or unverified

- **Reasoning tokens per escalated step** at `high` for each model are not published. Scenario B uses a ratio derived from AA cost per task, which includes input and answer tokens and comes from AA's workload, not Alfred's.
- **Gateway access for `gpt-6.2-sol`**: Cloudflare lists it under Unified Billing [CF], but the repo saw a 401 on 2026-11-18. This was not re-probed (it would need a live call with the owner's credentials).
- **Default effort for GPT-6.2 Sol** is not stated in [O-reason] or [O-model] (6.1 Sol defaults to `medium`).
- **Long-context price for Sol**: OpenAI says input is 2x ($4) above 272K [O-model], [O-price]. Cloudflare's model page says $3 [CF]. This does not matter for a 30K step.
- **Whether OpenAI bills the uncached half as a cache write** on every request (automatic caching) or only on an explicit cache request was not checked. The cost table gives both ends.
- **Tokenizer difference**: the same text may give a different token count on Claude's 4.7+ tokenizer than on OpenAI's. The estimate uses the same token counts for both.
- **Vals AI numbers** were read only as relayed by a secondary site [Vals]. Vals itself shows inconsistent figures, as that site also notes.
- **Writing-quality benchmarks** (AA-PersonalityBench Slop, Transparency): the index pages exist, but the per-model values for these three models were not readable from the fetched page.
- **Opus 5.5 index drift**: AA moved the Opus 5.5 index from 58 at launch to 59, as reported by the datastudios page that relays [Vals]. All AA numbers are rolling, so check them again before you quote them.
- **[TNS]** is n=1 per test at default effort (Opus `medium`). It is not a `high`-effort measurement.
