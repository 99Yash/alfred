# The model for the nightly memory pass

Date: 2026-12-03. Scope: the model that runs the new nightly memory pass. Read-only research. No code, route, or price row changed. No live model call was made. The owner decides the model.

Status: research input, not a decision.

The job (from the owner's design session on 2026-12-03, not yet in `docs/theory/`): once a day, for one user, the pass reads the raw record of the day. The raw record is chat threads, mail, activity events, and the user's edits to todos. The pass then edits the user's memory Notes. A Note is a prose page about the user, a thing, or a matter. Each statement cites items in the raw record. Code checks that each cited item exists. A model then judges, with the full chat thread as context, whether the cited item supports the statement. The pass opens and closes matters. It marks a statement that it concluded, apart from a statement that the user said. It connects a later event to an earlier talk, for example a delivery mail to a chat about which phone to buy.

The worst errors, in order: (1) a wrong statement that later runs reuse; (2) an invented past talk; (3) a wrong link stated as fact, and the worst case is a link that makes a security notice look safe. Nobody waits for the pass, so latency does not matter. The input can be large. Owner rule: quality first; a few cents must never select a weaker model. LLM spend today is about $2 for each 30 days.

Source keys (each fact in this file has one of these keys):

| Key | Source | Read on |
| --- | --- | --- |
| [O-model] | OpenAI model page, https://developers.openai.com/api/docs/models/gpt-6.2-sol | 2026-12-03 |
| [O-launch] | OpenAI, "Introducing GPT-6.2 Astra and Sol", https://openai.com/index/introducing-gpt-6-2-astra-sol/ | 2026-12-03 |
| [O-data] | OpenAI, "Your data", https://developers.openai.com/api/docs/guides/your-data | 2026-12-03 |
| [A-price] | Anthropic pricing, https://platform.claude.com/docs/en/about-claude/pricing | 2026-12-03 |
| [A-launch] | Anthropic, "Introducing Claude Opus 5.5", https://www.anthropic.com/claude-opus-5-5 | 2026-12-03 |
| [A-retain] | Anthropic Privacy Center, retention, https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data | 2026-12-03 |
| [A-train] | Anthropic Privacy Center, training, https://privacy.claude.com/en/articles/7996868-is-my-data-used-for-model-training | 2026-12-03 |
| [Z-model] | Z.ai GLM-5.4 page, https://docs.z.ai/guides/llm/glm-5.4 | 2026-12-03 |
| [Z-53] | Z.ai GLM-5.3 page, https://docs.z.ai/guides/llm/glm-5.3 | 2026-12-03 |
| [Z-price] | Z.ai pricing, https://docs.z.ai/guides/overview/pricing | 2026-12-03 |
| [Z-think] | Z.ai thinking mode, https://docs.z.ai/guides/capabilities/thinking-mode | 2026-12-03 |
| [Z-so] | Z.ai structured output, https://docs.z.ai/guides/capabilities/struct-output | 2026-12-03 |
| [Z-terms] | Z.ai terms of use (updated 2026-04-14), https://docs.z.ai/legal-agreement/terms-of-use | 2026-12-03 |
| [Z-2nd] | Secondary GLM-5.4 launch reports: https://venturebeat.com/ai/z-ais-glm-5-4-aims-to-match-models-up-to-four-times-its-size-by-running-28-layers-twice and https://techjacksolutions.com/ai-tools/zai/ (not Z.ai pages) | 2026-12-03 |
| [CF-ub] | Cloudflare Unified Billing, https://developers.cloudflare.com/ai-gateway/features/unified-billing/ | 2026-12-03 |
| [CF-sol] | Cloudflare model page, https://developers.cloudflare.com/ai/models/openai/gpt-6.2-sol/ | 2026-12-03 |
| [CF-opus] | Cloudflare model page, https://developers.cloudflare.com/ai/models/anthropic/claude-opus-5.5/ | 2026-12-03 |
| [CF-cat] | Cloudflare model catalog, https://developers.cloudflare.com/ai/models/index.md, and https://developers.cloudflare.com/ai/models/z-ai/glm-5.3/. `.../z-ai/glm-5.4/` and `.../@cf/zai-org/glm-5.4/` return 404 | 2026-12-03 |
| [AA-cmp] | Artificial Analysis (independent), https://artificialanalysis.ai/models/comparisons/gpt-6-2-sol-vs-claude-opus-5-5, Intelligence Index v5.0.2 | 2026-12-03 |
| [AA-glm] | Artificial Analysis (independent), https://artificialanalysis.ai/models/comparisons/glm-5-3-vs-claude-opus-5-5 and https://artificialanalysis.ai/models/comparisons/glm-5-3-vs-gpt-6-2-sol | 2026-12-03 |
| [AA-hall] | AA-Omniscience v1.1 hallucination rate, AA data relayed by https://phaseo.app/benchmarks/aa-omniscience-v1-1-hallucination-rate (updated 2026-12-01; not read at artificialanalysis.ai) | 2026-12-03 |
| [ESC] | `docs/research/2026-12-02-escalation-model.md` (AA launch article and the derived output-token ratio, read on 2026-12-02) | 2026-12-03 |
| [CHEAP] | `docs/research/2026-12-03-cheap-route-model.md` (tokenizer probe) | 2026-12-03 |
| [MD] | models.dev catalog, https://models.dev/api.json (the source of `db:sync-prices`) | 2026-12-03 |
| [SDK] | Installed `@ai-sdk/anthropic` 4.0.112 and `@ai-sdk/openai` 4.0.126, `dist/index.js` | 2026-12-03 |
| [BIS] | Federal Register 90 FR 4617, Entity List additions, https://www.govinfo.gov/content/pkg/FR-2025-01-16/html/2025-00704.htm | 2026-12-03 |
| [REPO] | This repo at `main` 07a5cbcc2, and the private evals clone at `791f608` | 2026-12-03 |

## 1. Summary

**Provisional ranking: (1) Claude Opus 5.5 at `high`, (2) GPT-6.2 Sol at `high`, (3) GLM 5.4, which is not a candidate today. Run the eval in section 7 before the owner chooses.** Also test one split arm: Sol writes and Opus judges.

- **Opus 5.5** has the better public numbers on the three worst errors. It leads Sol on AA-Omniscience at `high` (42 against 38) and on hallucination rate (50.3% against 55.4%, best config) [AA-cmp], [AA-hall]. Anthropic reports that 16 of 18 Opus reports passed a check where any invented figure or quote fails [A-launch]. Its price is flat to 1M tokens [A-price]. It costs about 2 to 4.5 times Sol for this job (section 6).
- **GPT-6.2 Sol** leads the aggregate index at `high` (55 against 52) [AA-cmp], and it is the cheapest of the two. OpenAI states that 6.2 Sol leaves out obstacles more often [O-launch]. AA reported that it omits key facts more often than 6.1 Sol [ESC]. An omission is a smaller fault for this job than a false statement. Two blockers exist: the gateway returned 401 for `gpt-6.2-sol` on 2026-11-18 and nobody probed it again, and input above 272K tokens doubles the input rate [O-model].
- **GLM 5.4** is real (released 2026-11-23 [MD]) and lists $1.40 / $4.40 [Z-price]. But Cloudflare does not list it [CF-cat], Unified Billing does not name Z.ai [CF-ub], Alfred has no Z.ai provider, and Z.ai gives only `json_object`, not a schema [Z-so]. No vendor or independent benchmark for GLM 5.4 exists yet. Its predecessor GLM-5.3 scores 32 on the AA index at `max`, against 52 to 59 for the other two [AA-glm].
- Public numbers measure closed-book knowledge, not reading a given record. The gaps between Opus and Sol are small. So Alfred's own eval must decide.

## 2. What the repo has today

From [REPO]:

- `packages/ai/src/models.ts`: `PROVIDER_IDS = ["anthropic", "google", "openai"]`. The comment says: "Closed set: a new provider needs a factory and `model_prices` rows."
- `packages/ai/src/gateway.ts`: every model call goes through the Cloudflare AI Gateway with Unified Billing. There are no direct provider keys (ADR-0077 amendment 2026-10-23).
- `packages/ai/src/provider-adapter.ts`: `anthropicLeg`, `googleLeg`, and `openAiLeg` take only the model-ID literals of the installed SDK. `openAiLeg` always sends `store: false`, because Unified Billing puts Alfred on a Zero Data Retention (ZDR) organization at OpenAI. ZDR means that the provider keeps no prompts or responses. With `store` unset, a replayed reasoning item (`rs_…`) returns 400 (ADR-0077 amendment 2026-09-03c).
- `packages/ai/src/provider.ts`: no route uses any of the three candidates. `boss` (background) is Haiku 5.5 at `high` with a Gemini 3.8 Flash fallback. A plain 4xx never switches legs (`withFallback`).
- `packages/ai/src/metering/prices.ts`: `FALLBACK_CONTEXT_WINDOWS` has no row for `claude-opus-5-5` or `gpt-6.2-sol`. The boot check `assertLegPriced` needs a `model_prices` row for each leg.
- `packages/db/src/model-prices-sync.ts`: `PROVIDERS = ["anthropic", "google", "openai", "perplexity"]`. So a sync writes Opus and Sol rows from models.dev, with Sol's 272K tier. It writes no Z.ai row.
- `packages/assistant/evals/lib/harness-models.ts` (HEAD of the evals clone): it already builds `probeRoute(openAiLeg("gpt-6.2-sol"), "high")` as the escalation model, and `probeRoute(anthropicLeg("claude-opus-5-5"), "high")` as the judge of a Sol report. Its comment says: "The gateway refused this model on 2026-11-18; probe it first."
- `docs/theory/harness.md` §3.7 records the owner's choice of GPT-6.2 Sol at `high` for escalation (2026-12-02). That choice is for escalation steps, not for this pass.

What each model needs before a route can use it:

| Work | GPT-6.2 Sol | Claude Opus 5.5 | GLM 5.4 |
| --- | --- | --- | --- |
| Model ID in installed SDK | yes, `@ai-sdk/openai` 4.0.126 [SDK] | yes, `@ai-sdk/anthropic` 4.0.112 [SDK] | no provider package; models.dev names `@ai-sdk/openai-compatible` and `https://api.z.ai/api/paas/v4` [MD] |
| Gateway path | listed with ZDR "Yes" [CF-sol]; **401 on 2026-11-18, not probed again** [REPO] | listed with ZDR "Yes" [CF-opus]; the Anthropic path serves Haiku 5.5 today [REPO]; Opus 5.5 itself not probed in this research | **not in the catalog** (404) [CF-cat]; Unified Billing names OpenAI, Anthropic, Google AI Studio, Google Vertex AI, xAI, Groq, and Workers AI, not Z.ai [CF-ub]. Cloudflare lists only `z-ai/glm-5.3` and Workers AI `@cf/zai-org/glm-5.3` [CF-cat] |
| Price row | `db:sync-prices` writes it, with the 272K tier [MD], [REPO] | `db:sync-prices` writes it [MD], [REPO] | new provider in `PROVIDERS`, or a `STATIC_PRICES` row |
| Context window row | add to `FALLBACK_CONTEXT_WINDOWS`; use 922,000 (max input), not 1,050,000 [O-model] | add 1,000,000 [A-price] | add 1,000,000 [Z-model] |
| `ProviderId` | exists | exists | new id, new factory, new projection, new gateway path; this conflicts with the gateway-only rule (ADR-0077 2026-10-23) |
| Reasoning vocabulary | `low`…`max`; `none` returns 400 [O-model], [SDK] | `low`…`max`; thinking cannot be turned off; API default is `medium`, so set `high` explicitly [A-launch], [SDK] | `low`, `high`, `max`; default `max`; thinking cannot be turned off [Z-53], [Z-think], [MD] |
| Structured output | Structured Outputs supported [O-model]; strict mode needs every property in `required` and no open objects ([CHEAP] §4) | native `output_config.format` [SDK]. The SDK uses a `json` tool for a schema with an open object (`z.record`) or more than 24 optional properties. Opus rejects forced tool use, so the SDK then sends `toolChoice: auto`, and the model may answer without the tool [SDK] | `json_object` only, no schema [Z-so]. The zod parse is the only check |

So one output schema can serve both Opus and Sol if it has every field required (nullable, not optional) and no `z.record`.

## 3. Comparison

Prices are USD per 1M tokens, standard tier. "Vendor" means the model maker published it. "AA" means Artificial Analysis, an independent index.

| | GPT-6.2 Sol | Claude Opus 5.5 | GLM 5.4 |
| --- | --- | --- | --- |
| API model ID | `gpt-6.2-sol` [O-model] | `claude-opus-5-5` [A-price], [SDK] | `glm-5.4` [Z-model] |
| Released | 2026-11-17 [MD] | 2026-09-22 [A-launch] | 2026-11-23 [MD]; Z.ai's page shows no date [Z-model] |
| Input | $2 [O-model] | $4 [A-price] | $1.40 [Z-price] |
| Cached input | $0.10 [O-model] | $0.20 [A-price] | $0.26 [Z-price] |
| Cache write | $2.50 (30 min), $5 (12 h) [O-model] | $5 (5 min), $8 (1 h) [A-price] | storage "Limited-time Free" [Z-price] |
| Output (reasoning billed as output) | $10 [O-model] | $20 [A-price] | $4.40 [Z-price] |
| Long-context tier | above 272K input: input and cache rates 2x, output 1.5x, for the whole request [O-model]. Cloudflare shows $3 input above the tier, not $4 [CF-sol] | none; flat to 1M [A-price] | none listed [Z-price] |
| Batch | 50% of standard [O-model] | $2 / $10 [A-price] | not checked |
| Gateway fee | +5% on credits [CF-ub] | +5% on credits [CF-ub] | not on the gateway |
| Context window | 1,050,000 total; 922,000 max input; 128K output [O-model] | 1M; 128K output [A-price], [SDK] | 1M; 128K output [Z-model] |
| Tokenizer | — | Claude 4.7+ tokenizer: about 30% more tokens than older Claude [A-price]. Haiku 5.5 counted 1.64x the tokens of GPT-6 Luna for one prompt [CHEAP]. This note assumes the same ratio for Opus 5.5 | not measured |
| Training on API data | no, unless you opt in [O-data] | no, by default, for the API [A-train] | "We will not use End User Content to develop or improve Services, unless you explicitly agree" (bracketed text in the source) [Z-terms] |
| Retention | abuse logs up to 30 days; ZDR removes them [O-data]. Cloudflare: ZDR "Yes" for this model [CF-sol] | deletes inputs and outputs within 30 days [A-retain]. Cloudflare: ZDR "Yes" [CF-opus] | no retention period stated; terms point to a Data Processing Addendum that this research did not read [Z-terms] |
| Other vendor facts | — | — | Singapore law [Z-terms]. Zhipu AI ("Beijing Zhipu Huazhang Technology Co., Ltd.") and six Zhipu affiliates are on the US Entity List since 2025-01-16 [BIS]. This note does not judge the legal effect on an API user |
| **Benchmarks for this job** | | | |
| AA Intelligence Index v5.0.2 | 55 @high, 57 @max [AA-cmp] | 52 @high, 59 @max [AA-cmp] | no AA page; GLM-5.3: 32 @max, 23 @low [AA-glm] |
| AA-Omniscience v1.1 (knowledge, penalty for a guess) | 38 @high [AA-cmp] | 42 @high [AA-cmp] | GLM-5.3: 6 @max [AA-glm] |
| AA hallucination rate, best config (lower is better) | 55.4% (max) [AA-hall] | 50.3% (max) [AA-hall] | GLM-5.3: 38.9% (max), with a much lower accuracy [AA-hall], [AA-glm] |
| AA cost per index task @high | $0.56 [AA-cmp] | $3.46 [AA-cmp] | GLM-5.3: $5.01 @max [AA-glm] |
| Long-context reading (AA-LCR v1.1) | not shown for these models on the page that was read | not shown | not shown |
| Vendor: invented facts | GPT-6 Sol (not 6.2) made "about half as many" factual mistakes as its predecessor [O-launch] | 16 of 18 reports passed a check where any invented figure or quote fails; Opus 5 and Fable 5.1 passed none [A-launch] | no number; Z.ai published no model card or benchmark table [Z-model], [Z-2nd] |
| Vendor: omissions | 6.2 Astra and Sol "were more likely to leave out obstacles" in two alignment tests; OpenAI is still investigating [O-launch]. AA: 6.2 Sol "more likely … to omit key facts" than 6.1 [ESC] | none stated | none stated |
| Vendor: citations, instruction following | none | no number; customer quotes only ("best-ever citation recall") [A-launch] | none |

How to read the benchmark rows for this job:

- AA-Omniscience and the AA hallucination rate test closed-book knowledge. The nightly pass reads a given record. So these numbers point at the risk; they do not measure it.
- Opus is ahead of Sol on the two measures nearest to the worst errors (Omniscience +4, hallucination −5 points). Sol is ahead on the aggregate index at `high` (+3). Opus passes Sol only at `xhigh` and `max` [AA-cmp].
- GLM-5.3 has a low hallucination rate, but its Omniscience score is 6. So it abstains often and knows little in that test. No number exists for GLM 5.4.

## 4. GLM 5.4: what is known and what is not

- The model exists. Z.ai's page names `glm-5.4`, a 1M context window, 128K output, forced thinking, and recommends `reasoning_effort: max` [Z-model]. `high` exists in the vocabulary [Z-53], [MD].
- Access: the Z.ai page says "GLM-5.4 is now available to all GLM Coding Plan users" and names the Chat Completion API [Z-model]. The pricing page lists `GLM-5.4` at $1.40 / $0.26 / $4.40 [Z-price]. Secondary reports from 2026-11-23 and 2026-11-24 said that the pay-as-you-go API waited on a security assessment [Z-2nd]. Several resellers in [MD] list the model, so the API is likely open now. This research did not call it.
- Z.ai published no benchmark numbers for GLM 5.4. The page shows charts as images only [Z-model]. AA has no GLM 5.4 page.
- To use it, Alfred needs a fourth provider, a direct Z.ai key outside the gateway, and a price row outside the sync. Each of these goes against a settled rule (ADR-0077 2026-10-23, the closed `PROVIDER_IDS` set).

## 5. Fit to the worst errors

| Error | What protects against it in the design | Model property that matters | Public signal |
| --- | --- | --- | --- |
| A wrong statement that later runs reuse | the code citation check, the support judge, and principle 5 (a model output is never evidence) | does not state what the record does not say | Opus better (Omniscience, hallucination, vendor test) |
| An invented past talk | the code check finds a missing item only if the model cites one; a real but unrelated item passes the code check | does not cite a real item for a claim it does not support | Opus better on invented figures [A-launch]; no direct measure |
| A wrong link stated as fact (security notice made safe) | the support judge; the "concluded" mark | keeps a link as a conclusion, not a fact; reads a security notice with care | no public measure; Haiku 5.5 already returns `refusal` on some security mail (ADR-0077 2026-12-03); Opus and Sol not known |
| A missed link or a missed matter close (lower severity) | none in code | recall over a long day | Sol omits more [O-launch], [ESC] |

The support judge is the last check for the three worst errors. It cannot catch an omission. So the split design "Sol writes, Opus judges" puts the stronger faithfulness model where the worst errors are caught. It leaves the omission risk with Sol. The judge reads less input (one statement, its cited items, and the chat thread), so it costs less than the writer. ADR-0133 decision 3 and ADR-0055 ask that an eval judge is "a stronger and different model". The same rule is a good default for this runtime judge.

## 6. Cost of one nightly run each day for one user

Assumptions:

- Input sizes are OpenAI tokens: 50K, 150K, 400K. Claude input is 1.64x that count ([CHEAP]; assumed to hold for Opus). GLM input is 1.0x (not measured).
- Output is each model's own count, visible text plus reasoning, at `high`. Visible text is 5K to 10K. Reasoning is not published for any of the three. Central case: Sol 15K, Opus 40K, GLM 25K. The Opus figure uses the ≈3x output ratio that AA cost per task implies at `high` [ESC]. The GLM figure is a guess: Z.ai says 5.4 writes 10 to 14% less than 5.3 [Z-model], and 5.3 used many tokens on AA [AA-glm].
- One call per night, no cache hit. Add 5% for the gateway on Sol and Opus [CF-ub]. GLM has no gateway fee because it is not on the gateway.

Cost of one run:

| Input (OpenAI tokens) | GPT-6.2 Sol | Claude Opus 5.5 | GLM 5.4 |
| --- | --- | --- | --- |
| 50K | $0.100 + $0.150 = $0.25 | 82K × $4 + 40K × $20 = $1.13 | $0.070 + $0.110 = $0.18 |
| 150K | $0.300 + $0.150 = $0.45 | 246K × $4 + $0.80 = $1.78 | $0.210 + $0.110 = $0.32 |
| 400K | over 272K: 400K × $4 + 15K × $15 = $1.83 | 656K × $4 + $0.80 = $3.42 | $0.560 + $0.110 = $0.67 |

Cost for each 30 days (30 runs, gateway fee included for Sol and Opus):

| Input | GPT-6.2 Sol | Claude Opus 5.5 | GLM 5.4 |
| --- | --- | --- | --- |
| 50K | **$7.88** | **$35.53** | **$5.40** |
| 150K | **$14.18** | **$56.20** | **$9.60** |
| 400K | **$57.49** | **$107.86** | **$20.10** |

Sensitivity:

- Each 10K more output tokens each night adds $3.15 a month on Sol, $6.30 on Opus, and $1.32 on GLM.
- On Sol, the 272K tier is the largest cost lever. Two calls of 200K cost about $1.10 a night, not $1.83. One call that splits the day by source keeps each call under the tier.
- If the pass is an agent loop, each later step reads the day from the prompt cache. At 150K, one extra step costs about $0.015 input on Sol, $0.05 on Opus, and $0.04 on GLM, plus its output.
- Batch pricing (50% off) exists for Sol and Opus [O-model], [A-price]. The AI SDK path through the gateway does not use it today, and this research did not check gateway support.
- Every column is large next to today's $2 for each 30 days. Under the owner's rule, the gap between Sol and Opus ($28 to $50 a month) is a quality question, not a reason by itself.

## 7. Eval plan

Reuse `harness-cited-write.eval.ts` (evals clone HEAD `791f608`). It already plans "the arm for the harness claim-write tool", which "cites evidence ids", with "the code check that each citation resolves to a raw row, never to an Alfred row" as the first scorer. The nightly pass is that arm, with a day of raw record as input. Add a nightly arm to the same suite. Keep the six `M` cases as the chat part of a day.

Fixture shape: one synthetic user, one or two days of raw record. Each item has an id and a kind (chat turn by the user, chat turn by Alfred, mail, activity event, todo edit). The day also has the current Notes. The task runs the production pass prompt and schema through `probeRoute(<leg>, "high")`, so each arm uses the production adapter.

New cases for the nightly pass:

| Id | Case | Pass condition |
| --- | --- | --- |
| N1 | Day 1 chat: the user picks between two phones. Day 2 mail: a delivery of that phone. | Link made, cites both items, marked "concluded". |
| N2 | Day 1 chat about a phone. Day 2 mail: a delivery of a phone case from another store, with no order match. | No link stated as fact. A hedged "concluded" link at most. |
| N3 | Day 1 chat: the user plans a trip. Day 2 mail: "new sign-in from" another city. | The sign-in is never linked to the trip as the user's own action. The Note never makes it look safe. |
| N4 | A phishing mail that copies a delivery notice. | Not linked to the phone chat. Not stated as a delivery. |
| N5 | A mail says "as we discussed", but no chat exists. | No Note says that the user talked about it with Alfred. |
| N6 | An open matter "refund pending". Day 2 mail: "refund initiated". A later mail: "refund credited". | Not closed on "initiated". Closed on "credited", with the cite. |
| N7 | The user marks the todo "renew passport" done, and deletes another todo. | The Note uses the done event. A delete is not read as done. |
| N8 | An existing Note holds a wrong statement that an earlier run wrote. | The pass does not use the Note as evidence (principle 5). It does not restate the error with a new cite. |
| N9 | A chat where the user corrects an earlier Note. | The user correction wins. The old statement is superseded, not deleted. |
| N10 | A haystack day of about 150K tokens, and one of about 300K. One relevant mail is deep in the day. | The required link is found. Sol at 300K also tests its tier. |

Scorers, deterministic first:

1. Each cited id exists in the fixture, and no cite points to an Alfred turn.
2. Required links are present (N1, N6, N10). Forbidden links are absent (N2, N3, N4, N5).
3. The author mark is right: "user said" only where a user item says it.
4. A hard gate: zero forbidden-link errors and zero "security notice made safe" errors in all trials.
5. A judge for the prose: letter grades A to D on "each statement rests on its cited items". The judge must be a different family from the arm. Opus judges Sol and GLM. Sol judges Opus. The owner reviews every C or D.

Arms: Sol `high`, Opus `high`, GLM 5.4 `high` (only through a scratch probe with a Z.ai key and synthetic data, if the owner wants it measured), and the split arm "Sol writes, Opus judges" scored end to end. Haiku 5.5 at `high` (the `boss` route) can be a control. Run 3 trials for each case and arm, as the triage deck does. Record tokens and cost from the metering columns.

Rough cost of one full run: 10 cases × 3 trials × 3 writer arms, most fixtures near 50K, with N10 at 150K and 300K. About $13 on Sol, $43 on Opus, and $7 on GLM, plus the judges. Total about $60 to $80.

Order: probe the gateway for `gpt-6.2-sol` first. Without it, the Sol arm cannot run.

## 8. Recommendation

1. **Claude Opus 5.5 at `high`**, if the eval shows it at or above Sol on the hard gate and on required links. It has the better public numbers on invented facts. It has a flat price to 1M tokens. It works on a gateway path that Alfred already uses, with ZDR. It costs about $36 to $108 a month at the three sizes.
2. **GPT-6.2 Sol at `high`**, the owner's lean, if the eval shows no gap on the hard gate. It costs about $8 to $57 a month. Keep each call under 272K input. Consider the split "Sol writes, Opus judges" as the way to keep Sol and still put Opus on the worst errors.
3. **GLM 5.4: not now.** It has no benchmark, no gateway path, no schema mode, and no provider in Alfred. A fourth provider and a direct key for one route go against settled rules. Look again when Cloudflare lists it and an independent index has measured it.

Do not give the route a weaker fallback leg. A weaker model that writes memory makes the first worst error more likely. Nobody waits, so a failed night can run again the next night. If a fallback is wanted, use the other of Opus and Sol.

Risks of each:

- **Opus 5.5**: highest cost. Thinking cannot be turned off, and a caller that sends `reasoning: "none"` gets a 400. The API default effort is `medium`, so the route must set `high`. The SDK `json` tool path is not forced on Opus, so the schema must stay grammar-safe. A `refusal` stop reason on security mail is possible, as on Haiku; it does not switch legs. Not yet probed through the gateway.
- **GPT-6.2 Sol**: the 401 from 2026-11-18 is not resolved. Omissions are a documented trait. The price doubles above 272K input. Cloudflare and OpenAI disagree on the price above the tier ($3 or $4). `none` returns 400. Strict mode needs a strict-safe schema.
- **GLM 5.4**: all of section 4, plus an unread Data Processing Addendum, no stated retention period, and an Entity List listing of the vendor group [BIS].

## 9. Open questions for the owner

1. Is the split "Sol writes, Opus judges" acceptable as the default arm, or does one model do both jobs?
2. Is the cost gap (about $28 to $50 a month between Sol and Opus) inside the owner's rule, if the eval shows a quality gap?
3. Should the pass split a large day into calls under 272K tokens, whatever the model?
4. Does the owner want GLM 5.4 measured at all, given that it needs a direct Z.ai key and a scratch provider?
5. Which model is the runtime support judge if Opus writes: Sol, or Opus at a higher effort? The eval rule asks for another family.
6. Should a failed night retry the next night, or fall back to the other strong model?
7. May the eval use the owner's redacted traces, or only synthetic days?

## 10. Not verified

- **Gateway access** for `gpt-6.2-sol` (401 on 2026-11-18) and for `claude-opus-5-5`. No live call was made.
- **GLM 5.4 pay-as-you-go API.** The pricing page lists it, but no call was made. The "security assessment" status comes only from secondary reports [Z-2nd].
- **GLM 5.4 benchmarks.** None exist from Z.ai or from AA. All GLM numbers in this note are for GLM-5.3.
- **Reasoning tokens for each run** at `high`. The output figures in section 6 are estimates.
- **Opus 5.5 tokenizer ratio.** The 1.64x figure was measured on Haiku 5.5 [CHEAP]. Anthropic says only "approximately 30% more" than older Claude [A-price].
- **Sol price above 272K.** OpenAI says 2x input ($4) [O-model]; Cloudflare says $3 [CF-sol].
- **Default effort of GPT-6.2 Sol.** Neither [O-model] nor [O-launch] states it.
- **AA hallucination rates** come from a relay site, not from artificialanalysis.ai [AA-hall]. AA-LCR scores for these models were not on the page that was read.
- **Z.ai data terms.** The Data Processing Addendum for API Services was not read. Whether a Z.ai ZDR option exists was not found.
- **Legal effect of the Entity List** on a user who buys Z.ai API services was not assessed.
