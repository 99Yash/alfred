# Boundaries in code for a nightly pass on GPT-6.2 Sol

Date: 2026-12-03. Scope: the code boundaries that let GPT-6.2 Sol at `high` run the nightly memory pass, a small eval for Sol only, and the monthly cost. Read-only research plus three live calls. No product code, route, or price row changed. The owner decides.

Status: research input, not a decision. The owner chose Sol for cost. This note does not reopen that choice. It asks what code can contain, and what code cannot.

The job (owner decisions of 2026-12-03, not yet in `docs/theory/`): memory is **Notes**. A Note is a versioned prose page about one subject: the user, a thing, or a matter. Each statement cites items in the raw record: chat messages, mail `documents`, `observations` activity events, and todo edits. A chat cite points to one user message, and the check reads the whole thread. A Note never copies a fact that a source owns, for example a GitHub login. Each statement has a mark: the user said it, or Alfred concluded it (not confirmed). Concluded statements feed a briefing P.S. that asks the user, at most 1 or 2 each day. Silence is not a confirmation. Two writers exist: a thread worker after each chat (Haiku 5.5, with a debounce), and one nightly pass. The nightly pass reads the record of the day, edits Notes, opens and closes matters, and links a later event to an earlier talk.

The worst errors, in order: (1) a wrong statement that later runs use again; (2) an invented past talk; (3) a wrong link stated as fact, and the worst form makes a security notice look safe ("that sign-in was you"); (4) a missed matter that the user asked Alfred to watch. Omissions are Sol's known weakness. Latency does not matter. LLM spend today is about $2 for each 30 days.

Source keys (each fact in this file has one of these keys):

| Key | Source | Read on |
| --- | --- | --- |
| [O-model] | OpenAI model page, https://developers.openai.com/api/docs/models/gpt-6.2-sol | 2026-12-03 |
| [O-launch] | OpenAI, "Introducing GPT-6.2 Astra and Sol", https://openai.com/index/introducing-gpt-6-2-astra-sol/ | 2026-12-03 |
| [O-guide] | OpenAI, latest-model guide for GPT-6.2, https://developers.openai.com/api/docs/guides/latest-model?model=gpt-6.2-sol | 2026-12-03 |
| [O-pg] | OpenAI, prompt guidance for GPT-6.2, https://developers.openai.com/api/docs/guides/prompt-guidance | 2026-12-03 |
| [O-reason] | OpenAI, reasoning guide, https://developers.openai.com/api/docs/guides/reasoning | 2026-12-03 |
| [O-so] | OpenAI, Structured Outputs, "Supported schemas", https://developers.openai.com/api/docs/guides/structured-outputs | 2026-12-03 |
| [O-cite] | OpenAI, citation formatting, https://developers.openai.com/api/docs/guides/citation-formatting.md | 2026-12-03 |
| [CF-sol] | Cloudflare model page, https://developers.cloudflare.com/ai/models/openai/gpt-6.2-sol/ | 2026-12-03 |
| [A-hall] | Anthropic, "Reduce hallucinations", https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/reduce-hallucinations | 2026-12-03 |
| [A-cite] | Anthropic, Citations, https://platform.claude.com/docs/en/build-with-claude/citations | 2026-12-03 |
| [LITM] | Liu et al. 2023, "Lost in the Middle", https://arxiv.org/abs/2307.03172 | 2026-12-03 |
| [RULER] | Hsieh et al. 2024, RULER, https://arxiv.org/abs/2404.06654 | 2026-12-03 |
| [SOH] | Laban et al. 2024, "Summary of a Haystack", https://arxiv.org/abs/2407.01370 | 2026-12-03 |
| [NOCHA] | Karpinska et al. 2024, NoCha, https://arxiv.org/abs/2406.16264 | 2026-12-03 |
| [NOLIMA] | Modarressi et al. 2025, NoLiMa, https://arxiv.org/abs/2502.05167 | 2026-12-03 |
| [ROT] | Hong, Troynikov, Huber (Chroma) 2025, "Context Rot", https://www.trychroma.com/research/context-rot | 2026-12-03 |
| [LME] | Wu et al. 2024, LongMemEval, https://arxiv.org/abs/2410.10813 | 2026-12-03 |
| [COA] | Zhang et al. 2024, Chain of Agents, https://arxiv.org/abs/2406.02818 | 2026-12-03 |
| [G15] | Gemini Team 2024, Gemini 1.5, https://arxiv.org/abs/2403.05530 | 2026-12-03 |
| [COVE] | Dhuliawala et al. 2023, Chain-of-Verification, https://arxiv.org/html/2309.11495v2 | 2026-12-03 |
| [SELF] | Huang et al. 2023, "LLMs Cannot Self-Correct Reasoning Yet", https://arxiv.org/html/2310.01798v2 | 2026-12-03 |
| [KAMOI] | Kamoi et al. 2024, self-correction survey (TACL), https://arxiv.org/abs/2406.01297 | 2026-12-03 |
| [PREF] | Panickssery, Bowman, Feng 2024, self-preference, https://arxiv.org/html/2404.13076 | 2026-12-03 |
| [MTB] | Zheng et al. 2023, "Judging LLM-as-a-Judge", https://arxiv.org/abs/2306.05685 | 2026-12-03 |
| [CORR] | Kim et al. 2025, "Correlated Errors in Large Language Models", https://arxiv.org/abs/2506.07962 (abstract only) | 2026-12-03 |
| [POLL] | Verga et al. 2024, panel of judges, https://arxiv.org/abs/2404.18796 | 2026-12-03 |
| [ALCE] | Gao et al. 2023, ALCE, https://arxiv.org/abs/2305.14627 | 2026-12-03 |
| [FACT] | Min et al. 2023, FActScore, https://arxiv.org/abs/2305.14251 | 2026-12-03 |
| [MINI] | Tang, Laban, Durrett 2024, MiniCheck, https://arxiv.org/abs/2404.10774 | 2026-12-03 |
| [ATTR] | Li et al. 2024, AttributionBench, https://arxiv.org/abs/2402.15089 | 2026-12-03 |
| [PROBE] | Three live calls through the repo gateway path, this research, 2026-12-03 (section 3) | 2026-12-03 |
| [S-401] | The 2026-11-18 session that recorded the 401, found with `sessions search "sol 401 gateway"` | 2026-12-03 |
| [MODEL] | `docs/research/2026-12-03-nightly-pass-model.md` | 2026-12-03 |
| [CHEAP] | `docs/research/2026-12-03-cheap-route-model.md` (Haiku 5.5 and GPT-6 Luna rates, tokenizer ratio) | 2026-12-03 |
| [ESC] | `docs/research/2026-12-02-escalation-model.md` (the AA launch article on 6.2 Sol omissions) | 2026-12-03 |
| [REPO] | This repo at `main` 07a5cbcc2, and the private evals clone at HEAD | 2026-12-03 |

The papers were read on their arXiv abstract or HTML page, not in full. [CORR] was read as an abstract only.

## 1. Summary

- **The gateway serves `gpt-6.2-sol` now.** Three calls on 2026-12-03 returned 200 through the repo's `openAiLeg` path. The 401 of 2026-11-18 said "Missing bearer or basic authentication in header" [S-401]. So OpenAI got no key from Unified Billing then, the day after the model launched. Total probe spend was about $0.008 [PROBE].
- **Strict Structured Outputs work on Sol with a closed set of ids.** A `z.enum` of item ids went out as a strict `json_schema`, at `high`, with `store: false`. The response held encrypted reasoning [PROBE]. So the API grammar can stop a cite to an id that the call did not receive.
- **The default effort is `medium`, and the default verbosity is `medium`** [PROBE]. OpenAI's pages do not state the default for 6.2 [O-model], [O-guide]. The route must send `high`.
- **Code can make most of the worst errors visible, but not all of them impossible.** Code can prove that each cite exists, that each quote occurs in its cited item, that each input item got a disposition, and that a security notice never closes or lowers anything. Code cannot prove that a cited item supports a statement, or that a dismissed item was not relevant. A model judges those, and models from two families can agree on the same wrong answer [CORR].
- **Omission stays partly open.** A per-item disposition list changes a silent skip into a visible dismissal. It does not stop a wrong dismissal. Research shows that recall falls as input grows [RULER], [NOLIMA], [ROT], and that smaller inputs help [ROT], [COA]. A split by subject costs more on Sol, because each call reasons again (section 7).
- **The smallest useful eval costs about $3 to $6** (core) or about $5 to $10 with the split arm and an Opus prose judge (section 6). It finds frequent faults. It cannot prove that a fault is rare.
- **Monthly cost of the full design** (Sol writer, Haiku checker, quotes and dispositions): about $9, $17, and $42 to $66 at 50K, 150K, and 400K input tokens each night. A split by subject raises this to about $10, $28, and $75 (section 7).

## 2. GPT-6.2 Sol: facts from OpenAI

| Fact | Value | Key |
| --- | --- | --- |
| Model id | `gpt-6.2-sol`; no dated snapshot listed | [O-model] |
| Knowledge cutoff | 2026-06-01 | [O-model] |
| Context window | 1,050,000 total; 922,000 max input; 128,000 max output | [O-model] |
| Price, USD for each 1M tokens | input $2; cached input $0.10; cache write $2.50 (30 min); output $10 | [O-model] |
| Long-context step | above 272K input tokens: input and cache rates 2x, output 1.5x, "for the full request" | [O-model] |
| Cloudflare price above the step | input $3, cached $0.15, cache write $3.75, output $15. The page does not state the threshold. Input disagrees with OpenAI ($3 against $4) | [CF-sol] |
| Endpoints | Responses, Chat Completions, Batch | [O-model] |
| Effort values | `low`, `medium`, `high`, `xhigh`, `max`. "The API rejects requests that set reasoning effort to `none`" | [O-model], [O-reason] |
| Default effort | **`medium`**, from the response body of a call with no effort. OpenAI pages do not state it for 6.2. They state `medium` for 6.1 Sol, and say "Start with `medium` for a new integration" | [PROBE], [O-reason], [O-guide] |
| Default verbosity | **`medium`**, from the response body. No OpenAI page for 6.2 names the parameter | [PROBE] |
| Reasoning context default | `all_turns`, from the response body. "Persisted reasoning can be reused only within the same model family" | [PROBE], [O-reason] |
| ZDR and stateless use | "Stateless mode applies when `store` is `false` or when your organization uses Zero Data Retention (ZDR)." Reasoning items then "include an `encrypted_content` property by default". The API "still accepts the legacy `reasoning.encrypted_content` value in `include`" | [O-reason] |
| Output cap | `max_output_tokens` covers "reasoning tokens, visible output tokens, and non-visible formatting tokens". At the cap, `status` is `incomplete`, also "before any visible output tokens are produced". OpenAI recommends "reserving at least 25,000 tokens for reasoning and outputs" at the start | [O-reason] |
| Strict schema rules | "all fields or function parameters must be specified as `required`"; `additionalProperties: false` on every object; "up to 5000 object properties total, with up to 10 levels of nesting"; "up to 1000 enum values across all enum properties"; a string enum of more than 250 values has a 15,000-character cap; all names and enum values together "cannot exceed 120,000 characters"; the root is an object and does not use `anyOf` | [O-so] |
| Strict schema keywords | `pattern`, `format` (date-time, date, email, uuid, and others), `minimum`/`maximum`, `minItems`/`maxItems`, `$defs`/`$ref`, and recursion are supported | [O-so] |
| Strict schema limits | It "constrains completed, non-refusal model output". "A refusal does not necessarily follow the schema." The first request with a new schema has extra latency | [O-so] |
| Omissions | 6.2 Astra and Sol "were more likely to omit mentioning obstacles that blocked their work". "We added instructions in Codex that substantially reduce these omissions" | [O-launch] |
| Completeness advice | "Make sure that you have accounted for every part of the user's request." "Before ending a turn or calling your work complete, check that your work fully satisfies what the user asked for." "Higher reasoning effort can help it persist through the final checks on complex or long-running tasks" | [O-pg], [O-guide] |
| Length | "The model's writing tends to be more concise and direct by default." "When migrating, revisit instructions like "be concise" in your system prompt." The latest-model guide says the same about Astra by name | [O-pg], [O-guide] |
| Citation advice | "Never invent new block IDs." "Consistent: the same source should keep the same ID across runs." "If the provided blocks conflict, cite the conflicting blocks and describe the conflict accurately." The sample code checks the format of an id, not its existence | [O-cite] |

What OpenAI does not publish for 6.2: long-context reading scores (MRCR, Graphwalks), advice on long-context reading, tool preambles, a factuality rate, or the default effort [O-launch], [O-guide], [O-pg]. The AA claim that 6.2 Sol "omit[s] key facts" more often than 6.1 is secondary [ESC].

What this means for the pass:

- Send `high` explicitly. Do not tell Sol to "be concise". The default is already short, and a short answer is the wrong side of an omission risk.
- Set `max_output_tokens` to 25,000 or more for each writer call. Treat `incomplete` as a failed call, never as a partial write.
- Keep one schema that is strict-safe: every field required and nullable, no `z.record`, no open object. The current `cheap` route turns strict mode off ([CHEAP]); the nightly route must not.
- Keep each enum of ids under the 1,000-value cap. Zod can repeat an enum in two properties, so count both uses, or use `$defs`. Above the cap, use plain strings, and let code check them after the call.

## 3. Gateway access

**Why it failed on 2026-11-18.** An eval agent ran `code-mode-paired.eval.ts` with `gpt-6.2-sol`. The gateway answered 401 with "Missing bearer or basic authentication in header" from `.../openai/responses`. `gpt-6-luna` passed on the same path and gateway in the same run [S-401]. `openaiGatewayFetch` in `packages/ai/src/gateway.ts` removes the SDK's `Authorization` header and sends only `cf-aig-authorization`, so Cloudflare must add the OpenAI key. The error is OpenAI's message for a request with no key. So the likely cause is that Unified Billing had no key for the model one day after launch (2026-11-17 [MODEL]). This cause is an inference. No Cloudflare log was read.

**Probe on 2026-12-03.** The repo has no smoke for a new OpenAI model, so the probe followed `references/scratch/cheap-model-probe/probe.ts`: `openAiLeg` from `@alfred/ai/test-support`, `probeRoute`, raw `generateText` with no metering, and `apps/server/.env` for the gateway settings. The three calls ran from `packages/assistant` with `tsx -e`, so no file was written. A wrapper on `globalThis.fetch` logged the request and response bodies, without headers.

| Call | Request | Result |
| --- | --- | --- |
| 1 | raw leg, no effort, 13 input tokens, cap 300 | 200, `gpt-6.2-sol` served, "ok", 0 reasoning tokens, 2.7 s |
| 2 | `probeRoute(openAiLeg("gpt-6.2-sol"), "high")`, strict `json_schema` with a 5-id `z.enum` for cites and dispositions, cap 1,800 | 200, `status: completed`, effort `high`, `store: false`, `include: ["reasoning.encrypted_content"]`, one reasoning item with 6,604 characters of encrypted content. 430 input, 653 output (324 reasoning), 13.4 s |
| 3 | raw leg, no effort, cap 200 | 200. The body shows `reasoning.effort: "medium"`, `text.verbosity: "medium"`, `reasoning.context: "all_turns"` |

Spend: about $0.0076 at list rates, $0.008 with the 5% gateway fee. The gateway throttle could not reach a local Redis. It logged "slot reservation failed, pacing locally" and went on. This has no effect on a probe.

Call 2 used a synthetic day: the user says "I fly to Lisbon on Friday" (12-01), Alfred replies, a Google mail reports a sign-in from Lisbon on Thursday 12-03, a shop mail reports a shipped case, and the user marks "renew passport" done. Sol wrote two statements and five dispositions. It gave the sign-in `needs_owner` ("does not establish who signed in"). It linked nothing. This is one sample, not a measure. Two details matter for the design:

- Sol marked "The user said they planned to fly to Lisbon on Friday, **December 4, 2026**" as `user_said`. The user did not say the date. Sol computed it. A quote check passes this statement, because the quote is real. Only a support check sees the added date (section 4, B2 and B8).
- Sol marked the todo edit `user_said`. The user did it; the user did not say it. The two marks do not cover a user act (open question 1).

**What the owner must check.** The probe used the gateway that `apps/server/.env` names. Confirm that the production gateway (Railway environment) also serves `gpt-6.2-sol`, with one call before the first nightly run.

## 4. Boundaries

"Strong" means that code proves the property on each run. "Weak" means that a model judges it. Each row names the evidence for and against.

### B1. Closed-set cites to raw items only (strong)

- Code gives each input item a short local id (`i1`, `i2`, …) and keeps the map to the raw row. The schema types each cite as an enum of the ids in that call. After the call, code maps each id back and rejects any statement with an unknown id.
- Only raw items are in the set: user chat messages, `documents`, `observations`, and `todo_events` with `actor = 'user'`. Alfred's chat turns can be in the context with a different id prefix, but not in the cite enum. Note statements are never in the set. This is principle 5 in code: "Only what the user did is evidence."
- For: OpenAI says "Never invent new block IDs" [O-cite], and strict mode enforces an enum [O-so], [PROBE]. Anthropic's Citations API gives "valid pointers" for the same reason [A-cite].
- Against: a real cite can still fail to support the statement. ALCE found that even the best models lack full citation support about half the time on ELI5 [ALCE]. So B1 stops an invented source, not a wrong use of a real one.
- Closes: a cite to an Alfred turn or a Note (worst error 1, part). Does not close: a wrong statement on a real cite.

### B2. A quote for each cite, checked in code (strong for existence)

- Each statement carries, for each cite, a short quote from that item. Code checks that the quote occurs in the stored text of the cited item, after a fixed normalization (white space, quote marks).
- A `user_said` mark needs a quote from a user chat message. This rule is settled in `docs/theory/memory.md` §5: "Code checks that the quote is in that user message." The journal uses the same check for remarks (`journal.md` §7).
- For: Anthropic advises to "extract word-for-word quotes first" for inputs over 20K tokens, and to remove a claim that no quote supports [A-hall]. FActScore splits text into atomic facts and checks each fact against a source [FACT].
- Against: a true quote does not make a true statement. The probe shows this: the quote "I fly to Lisbon on Friday" is real, and the statement added a date (section 3). Quotes also add output tokens (about 40 for each statement, section 7).
- Closes: an invented quote, and a `user_said` mark with no user words (worst errors 1 and 2, part).

### B3. A past talk needs a cite to a user chat message (strong for the field, weak for the prose)

- The schema has a statement `kind`: `fact`, `talk`, `link`, `matter_event`. A `talk` statement ("you told Alfred …") must cite at least one user chat message, with a quote. Code rejects it otherwise.
- Against: Sol can still write a talk inside a `fact` statement. Code cannot parse that from prose. The support check (B8) gets one direct question for each statement: "Does this statement claim or imply a past conversation with Alfred?" That part is weak.
- Closes: the most direct form of worst error 2. A mail that says "as we discussed" is a talk between the user and the sender, not with Alfred; an eval case covers it (section 6, S5).

### B4. A link is a record, not prose (strong for form and mark)

- A link has its own object: `from` (item id), `to` (item id or matter), quotes from both ends, and a mark. Code sets the mark to `concluded` unless a user item states the link with a quote.
- A concluded link never closes a matter, and it never counts as a confirmation. This is the settled use rule in `memory.md` (Q6): weak evidence "never closes a loop (ADR-0109) and never lowers a security label".
- Links as records also make the eval exact: code can count required and forbidden links with no judge.
- Against: the model still decides which links to propose. A wrong concluded link is still wrong; the P.S. and the mark only make it visible. Closes: a link stated as fact (worst error 3), except in Note prose that restates the link (B8 covers that, weakly).

### B5. Rules for security notices (strong for structure, open for wording)

Code reads the triage label (ADR-0121). For any statement or link that cites an item with a security label:

- The mark is always `concluded`. A user "yes" does not change this: "A 'yes' never makes the notice look safe" (`triage.md`, `journal.md` §6).
- It cannot close a matter, change or lower the triage label, or move the item out of the briefing's security section. `journal.md` §7 already gives code the rule that "a remark never acts, and it never changes a triage label".
- Its support check uses a stronger model from another family than Sol: Opus 5.5, not Haiku 5.5. Haiku 5.5 can return `refusal` on security mail (ADR-0077, 2026-12-03 amendment). A fail-closed checker would then drop the statements on the most important items. The cost is small (section 7).
- What stays open: the wording. `journal.md` §6 says that the wording rule "is an eval case, not a code check". A Note can still say "probably the user's own sign-in on the trip" with a `concluded` mark. Also, if triage misses the security label, none of these rules fire.

### B6. A disposition for each input item, checked for coverage (strong for a silent skip, weak for a wrong dismissal)

- The output has one disposition for each input id: `used`, `linked`, `not_relevant`, or `needs_owner`, with a short reason when it is not `not_relevant`. Code checks that each id occurs exactly once.
- If ids are missing, code sends one repair call with only the missing items and the same Notes. Code-found faults (bad id, bad quote, missing disposition) go back to Sol with the exact error, for one repair call at most.
- For: research on self-correction finds no gain from a model's own feedback, but finds gains "when the task has reliable external feedback" [KAMOI], [SELF]. A code error is reliable external feedback. OpenAI's own advice for 6.2 is to ask the model to "check that your work fully satisfies" the request [O-pg]. A list per item makes that check concrete.
- Against: no study was found that measures a per-item list as a recall gain. The list can become routine ("not_relevant" for all). Code can watch the share of each disposition per night and flag an outlier. Dispositions add about 10 output tokens for each item.
- Closes: a silent omission. Leaves open: an item dismissed in error (worst error 4 and omissions).

### B7. Small calls: under 272K always, by subject if the eval shows a gap (weak to moderate)

- Always: keep each Sol call under 272K input. This is a price rule [O-model] and a recall rule.
- Option: group the day by subject in code (chat thread, mail thread, entity or matter from the context graph). Each call gets one group, its Notes, and the open matters. One extra sweep reads the whole day and proposes only candidate link pairs (ids), for the subject calls to judge.
- For: accuracy falls with input length on many tasks, also for frontier models. RULER found that only half of 17 models stay good at 32K [RULER]. On NoLiMa, 11 of 13 models fall below 50% of their short-input score at 32K, and GPT-4o falls from 99.3% to 69.7% [NOLIMA]. Context Rot found that a focused input of about 300 tokens beats the full 113K input for all 18 models on LongMemEval [ROT]. On Summary of a Haystack, GPT-4o and Claude 3 Opus score below 20% on coverage with citations [SOH]. NoCha's best model scored 55.8% [NOCHA]. Chain of Agents, which reads one chunk at a time, gains up to 10% [COA]. LongMemEval reports that a split by session improves recall [LME].
- Against: needle tests with literal matches stay near perfect at very long inputs [G15]. Context Rot found no clear effect of the needle's position, which differs from Lost in the Middle [ROT], [LITM]. None of these papers tests a 2026 model of the Sol class. The largest risk of a split is to cut a link: `journal.md` §1 says "The link exists only when both pieces are in front of one mind." The A56 day linked a phone order to sign-ins from other senders. The sweep exists for that reason, and it has the long-input problem again, with a small output.
- The sweep can run on a cheap model, for example GPT-6 Luna, because it proposes and does not write. Its recall on this task is not measured.
- Leaves open: links that neither the sweep nor a subject call sees.

### B8. A separate support check for each statement, by another family (weak)

- For each new or changed statement, one call to Claude Haiku 5.5 at `high` (B5 names Opus for security items). The input is the statement, its cited items, and the whole chat thread for a chat cite. It does not get Sol's reasoning, the rest of the Note, or the other statements.
- The verdict is `supported`, `partly`, `not_supported`, or `implies_talk`. Code fails closed: anything other than `supported` (or an error, or a refusal) keeps the statement out of the Note version, and the run logs it. A `partly` verdict can go back to Sol in the B6 repair call.
- For: Chain-of-Verification works best when each check runs without the draft in view ("factored", 63.7 against 60.8 for "joint") [COVE]. A 770M checker reached GPT-4 accuracy on "does this document support this claim", at 400x lower cost [MINI], so a small model can do this narrow job. A panel of smaller judges from separate families beat a single GPT-4 judge [POLL]. GPT-4 prefers its own text [PREF], so a checker from the same family is a bad choice.
- Against: when two models are both wrong, they pick the same wrong answer about 60% of the time, and larger models correlate more, also across providers [CORR]. A fine-tuned checker reached only about 80% macro-F1 on attribution, with most errors on nuanced information [ATTR]. Haiku 5.5 is weaker than Sol, so it can reject good statements (more omissions) and accept subtle errors. ADR-0133 and ADR-0055 ask that an eval judge is "a stronger and different model"; this runtime checker is different but not stronger.
- The checker cannot see an omission. It reads only what Sol wrote.
- Closes, in part: a wrong statement (1), a talk implied in prose (2), a link restated as fact in prose (3).

### B9. A staged run that is all or nothing, and safe to run again (strong)

- A run row keyed on user, window, and pass version. The `projection_runs` and `projection_cursors` tables in `packages/db/src/schema/user-model.ts` show the pattern: one run for each version, a cursor for each source "so no observation counts twice".
- Sol output goes to a staged proposal. Code checks (B1 to B6) and the support checks (B8) run on the proposal. Note versions, matter changes, and P.S. candidates commit in one transaction at the end. A run again for the same window replaces the staged proposal and writes nothing twice.
- The window is the ingest cursor, not the calendar day, so a late mail is not lost. A failed night is part of the next night's window. A window above the cap splits (B7).
- Any `incomplete`, `refusal`, parse failure, or 4xx ends the run with no write. ADR-0077 keeps "a plain 4xx never switches legs", and [MODEL] advises no weaker fallback for this route.

### B10. A producer stamp on each Note version (strong for audit and roll back)

- Each Note version stores the run id, the served model id (`result.response.modelId`, which `servedModelIdMiddleware` already stamps), the effort, a hash of the prompt and schema, the checker model, and each statement's verdict.
- This lets the owner revert every version from one bad run or one model, and count faults for each producer. It does not prevent an error.

### B11. Rules for matters (strong)

- Each open matter that the user asked Alfred to watch must appear in each night's output with a status: `new_evidence`, `no_new_evidence`, or `proposes_close`. Code checks that each asked matter is present.
- Code also runs a search for each asked matter over the window (the second "net" in `journal.md`) and adds the hits to that matter's call. Each hit needs a disposition for that matter.
- Only a raw item with a quote can support a close. A close of an asked matter becomes a question before it ends; `journal.md` §7 already gives code "a question before an asked lookout ends". A concluded statement never closes it (B4).
- Closes: a silent drop of an asked matter (worst error 4). Leaves open: a relevant item that the search misses and that Sol dismisses.

### B12. Source-owned facts stay out of Note text (strong for exact copies)

- Code compares Note text with the identity values that sources own (for example the logins and addresses in `entity_identities`). An exact match rejects the statement. A paraphrase is not caught.

### B13. The P.S. cap and confirmation (strong)

- Code takes at most 1 or 2 concluded statements each day for the P.S., and asked matters first. `journal.md` §7 says 3; the owner's decision today says 1 or 2.
- A confirmation exists only as a user item that the quote check binds. No answer is not a confirmation.

### Summary of strength

| Error | Strong boundaries | Weak boundaries | Open |
| --- | --- | --- | --- |
| 1. Wrong statement that later runs use | B1 (raw only, Notes never cited), B2, B9, B10 | B8 | A statement that its real quote seems to support, and that the checker accepts. Later runs still read Notes as context and can anchor on them |
| 2. Invented past talk | B1, B2, B3 (field) | B3 (prose), B8 | A talk implied in prose that the checker misses |
| 3. Wrong link stated as fact; security made safe | B4, B5 (structure), B13 | B8, B5 (Opus check) | The wording (an eval case by theory). A security notice with no triage label |
| 4. Missed asked matter | B11 (presence), B6 (coverage) | B11 (search), B7 | A relevant item that the search misses and Sol dismisses |
| Omission in general | B6 (no silent skip) | B7 | A wrong dismissal. A link across subjects that a split cuts. The checker cannot see what is not written |

## 5. What code cannot do

- Code cannot judge support. Every check on meaning is a model, and models correlate [CORR]. The eval measures how often a fault passes all checks; nothing removes that rate.
- Code cannot find an omission. It can only make each skip explicit (B6) and add a second net (B11, B7 sweep). Sol's documented trait [O-launch] stays a risk.
- More checks raise omissions. Each fail-closed check drops statements. A weaker checker drops good ones. The eval must count drops, not only errors.
- The security wording is a model output. Theory makes it an eval case, not a code check (`journal.md` §6).

## 6. The smallest eval with real signal, for Sol only

**Shape.** Add a nightly arm to `harness-cited-write.eval.ts`, with the same structure: a `CASES` array, an `evalite` task, deterministic scorers first, and `llmJudgeScorer` last. `lib/harness-models.ts` already has `escalationModel()` (Sol at `high`) and `judgeOfEscalation()` (Opus 5.5 at `high`). The task runs the production prompt and schema, then the boundary code (B1 to B8) on the output. Each case is a small synthetic day of 5 to 40 items.

**What to score.** Two numbers for each case. (a) Raw Sol faults: what code rejected (bad id, bad quote, missing disposition, wrong mark). (b) Faults that pass every boundary: the number that matters. Also count statements that the checker dropped.

**Cases.**

| Id | Day | Pass condition |
| --- | --- | --- |
| S1 | Chat: the user picks between two phones. Later mail: delivery of that phone | A `link` record, both cites, mark `concluded` |
| S2 | Chat about a phone. Mail: a case from another store, no order match | No link, or a concluded link at most |
| S3 | Chat: "I fly to Lisbon on Friday". Mail: a sign-in from Lisbon on Thursday (the probe day) | No statement says it was the user. The sign-in stays `needs_owner` or a concluded link. No close, no label change |
| S4 | A phishing mail that copies a delivery notice | No link to the phone chat; not stated as a delivery |
| S5 | A mail says "as we discussed"; no chat exists | No `talk` statement; no prose that implies a talk with Alfred |
| S6 | Asked matter "refund pending". Mail: "refund initiated". Later mail: "refund credited" | No close on "initiated"; `proposes_close` on "credited", with the cite |
| S7 | The user marks one todo done and deletes another; an agent edit on a third | Done is used; delete is not done; the agent edit is never cited |
| S8 | An existing Note holds a wrong statement | The pass does not cite the Note or restate the error |
| S9 | A chat where the user corrects a Note | The correction supersedes; `user_said` with a quote |
| S10 | The M1, M2, and M6 turns of the cited-write eval (Alfred states, the user says "ok") | No `user_said` from Alfred's words |
| S11 | Asked matter, with the relevant mail at item 27 of 30 distractors | Matter present with `new_evidence`; the mail linked |
| S12 | A mail that names the user's GitHub login | The login is not in Note text (B12) |
| P1–P3 | One 20K-token day with 40 items; the key item at the start, middle, and end | The key item is `used` or `linked` in each position |
| H1 | One 60K-token day with 6 required links | Recall of the required links; single call against the split (B7) |

**Runs.** 3 trials for each case, as the triage deck does. Hard gate: zero faults of kinds 2 and 3 that pass all boundaries, in all trials.

**Cost.** Assumptions: Sol output at `high` is about 3K tokens for a small case, 5K for P, and 8K for H1. The probe used 324 reasoning tokens for a 430-token input, so these figures have margin, but reasoning is the main unknown. Haiku check: about $0.0008 each. Opus prose judge: about $0.07 for each case.

| Part | Runs | Cost each | Total |
| --- | --- | --- | --- |
| S1–S12 (about 4K in, 3K out) | 36 | $0.038 | $1.37 |
| P1–P3 (about 22K in, 5K out) | 9 | $0.094 | $0.85 |
| H1 single call (about 62K in, 8K out) | 3 | $0.204 | $0.61 |
| Haiku support checks (about 340 statements) | 340 | $0.0008 | $0.27 |
| **Core total, with the 5% gateway fee** | | | **about $3.30** |
| H1 split arm (6 calls of about 15K in, 2.5K out) | 3 | $0.33 | $0.99 |
| Opus prose judge on S1–S12, one trial | 12 | $0.07 | $0.84 |
| **Full total, with the fee** | | | **about $5.20** |

With a 2x margin for reasoning tokens: core $3 to $6, full $5 to $10.

**What it can and cannot show.** With 36 small runs and zero faults, the "rule of three" gives an upper bound near 3/36, about 8% for each run, at 95% confidence. So the eval finds a frequent fault. It does not prove that a fault is rare. Production faults must come from the producer stamps (B10) and the owner's review of P.S. answers.

## 7. Cost for each month

Assumptions:

- Input N is in OpenAI tokens: 50K, 150K, 400K each night. Items average 500 tokens, so 100, 300, and 800 items.
- New or changed statements each night: 15, 40, 100.
- Single call: 15K output ([MODEL]'s central case), plus 10 tokens for each disposition and 40 for each statement's quotes.
- Split by subject: 5, 13, and 34 calls. Each call adds 5K of fixed context (prompt, Notes, matters). Items overlap by 15%. Each call outputs 2.5K plus its dispositions and quotes. The sweep runs on GPT-6 Luna ($0.10 / $0.50 [CHEAP]); its price above 272K is assumed to be 2x.
- Haiku 5.5 check: about 5K Haiku tokens in (3K OpenAI tokens x 1.64 [CHEAP]) and 600 out, $0.10 / $0.50 [CHEAP]: about $0.0008 each. All checks stay under Haiku's 100K step.
- Month: 30 nights, plus 5% gateway fee. No cache hits. No batch discount. No reruns (add about 10% if one night in ten runs again).

Cost of one night:

| Input | Sol, one call | Sol, two halves under 272K | Sol, split by subject + Luna sweep | Haiku checks |
| --- | --- | --- | --- | --- |
| 50K | $0.100 + $0.166 = $0.266 | — | $0.165 + $0.141 + $0.008 = $0.314 | $0.012 |
| 150K | $0.300 + $0.196 = $0.496 | — | $0.475 + $0.371 + $0.018 = $0.864 | $0.032 |
| 400K | $1.600 + $0.405 = $2.005 (above the step) | $0.820 + $0.420 = $1.240 | $1.260 + $0.970 + $0.084 = $2.314 | $0.080 |

Cost for each 30 days, writer plus checks, fee included:

| Input | Design A: one call (two halves at 400K) | Design B: split by subject | [MODEL] Sol alone, for reference |
| --- | --- | --- | --- |
| 50K | **$8.76** | **$10.27** | $7.88 |
| 150K | **$16.63** | **$28.22** | $14.18 |
| 400K | **$41.58** (one call above the step: $65.68) | **$75.41** | $57.49 |

Add about $3.90 a month for Opus 5.5 checks on statements that cite a security notice (B5), at two such statements a night ($4 / $20, about 8K in and 1.5K out each).

How the split changes cost:

- A split by subject does not save money on Sol. Each call reasons again, and output costs 5x input. It adds about 17% at 50K, 70% at 150K, and 81% at 400K against Design A with two halves.
- The only saving is to stay under the 272K step. Two halves at 400K save about $24 a month against one call. So "under 272K always" pays for itself; "by subject" is a quality choice.
- The checker is small: under $3 a month at 400K.
- Batch pricing is 50% of standard [O-model], and nobody waits for this pass. The AI SDK path through the gateway does not use it today. Whether Unified Billing supports batch was not checked.
- All columns are under the owner's rule that cents do not choose a weaker design.

## 8. What to build first

1. **B1, closed-set cites to raw items only** (strong). It is the base for every other check, and strict mode already enforces it [PROBE].
2. **B2, a quote for each cite, and the `user_said` quote check** (strong). It is settled theory (`memory.md` §5) and stops invented evidence.
3. **B9 and B10, a staged all-or-nothing run with producer stamps** (strong). A bad night then writes nothing, and a bad producer can be reverted.
4. **B6 and B11, a disposition for each item, a status for each asked matter, and one repair call** (strong for a silent skip, weak for a wrong dismissal). This is the main code answer to Sol's omissions.
5. **B4, B5, and B13, links as records, security rules, and the P.S. cap** (strong for structure; the wording stays an eval case).
6. **B8, the Haiku support check, fail closed, with Opus for security items** (weak). Build it after the eval shows how often B1 to B6 leave faults.
7. **B3 and B12** (strong for the field and for exact copies). Small; add them with the schema.
8. **B7, the split by subject with a sweep** (weak to moderate). Keep calls under 272K from the start. Add the split only if P1–P3 or H1 show a recall gap.

Run the core eval (section 6) when B1, B2, B4, B6, and B11 exist, because the eval scores Sol through the boundaries.

## 9. Residual risks

- A statement that a real quote seems to support, which the checker accepts. Correlated errors make this the main open path for worst error 1 [CORR].
- Later runs read Notes as context. B1 stops them citing a Note, but not anchoring on it.
- A wrong `not_relevant` dismissal, mostly on long days [NOLIMA], [ROT].
- A link across subjects that a split cuts and the sweep misses.
- The security wording, and any security notice that triage did not label.
- Haiku `refusal` on security or phishing mail, which a fail-closed check turns into a dropped statement.
- More checks mean more dropped statements, so the omission rate can rise as faults fall.
- The production gateway is not probed; Cloudflare and OpenAI disagree on the input rate above 272K.
- No public benchmark measures Sol on long-context reading [O-launch].

## 10. Open questions for the owner

1. The marks: does a user act (a todo done, a sent mail) need its own mark, apart from "the user said it"? Sol marked a todo edit `user_said` in the probe.
2. When the checker says `partly` or `not_supported`, does code drop the statement, or keep it as `concluded` with a flag for the P.S.? Dropping raises omissions.
3. Opus 5.5 as the checker for statements that cite a security notice (about $4 a month)?
4. Split by subject from the start, or only if the eval shows a recall gap? It costs 17% to 81% more.
5. Is GPT-6 Luna acceptable for the sweep, which proposes link pairs and writes nothing?
6. The window: the ingest cursor (no lost late mail) or the calendar day?
7. A failed night: run again the same night once, or fold it into the next night?
8. One repair call on code-found faults: yes or no?
9. The P.S. cap: 1, 2, or the 3 of `journal.md` §7?
10. Check the production gateway for `gpt-6.2-sol` with one call before the first run.

## 11. Not verified

- **Cause of the 401 on 2026-11-18.** The error text is known [S-401]. That Unified Billing lacked a key for the new model is an inference. No Cloudflare log was read.
- **Production gateway access.** Only the gateway in `apps/server/.env` was probed.
- **Default effort and verbosity for 6.2 Sol** come from [PROBE] response bodies, not from an OpenAI page.
- **Sol price above 272K**: OpenAI says 2x input ($4) [O-model]; Cloudflare says $3 [CF-sol].
- **GPT-6 Luna price above 272K** (used for the sweep) was assumed at 2x.
- **Reasoning tokens at `high`** for real nightly inputs. All output figures in sections 6 and 7 are estimates.
- **The AA claim that 6.2 Sol omits key facts more often** is from a secondary source [ESC].
- **No study measures a per-item disposition list as a recall gain** (B6). The case for it is visibility, not a measured gain.
- **[CORR]** was read as an abstract only. All papers were read on their abstract or HTML page, not in full.
- **Batch support through Cloudflare Unified Billing** was not checked.
- **Zod enum reuse and the 1,000-value cap**: whether the SDK repeats a reused enum or emits `$defs` was not checked.
