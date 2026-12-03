# The fixed token cost of a chat call: tool definitions and the system prompt

Date: 2026-12-03. Scope: the chat `code_run` read path (ADR-0124) on `claude-haiku-5-5` (`standard` and `deep` routes, `packages/ai/src/provider.ts:84-96`). Read-only research. No product code changed. The owner decides.

Status: research input, not a decision.

Source keys (each external fact in this file has one of these keys):

| Key | Source | Read on |
| --- | --- | --- |
| [A-ts] | Anthropic, Tool search tool, https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool | 2026-12-03 |
| [A-tc] | Anthropic, Tool use with prompt caching, https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-use-with-prompt-caching | 2026-12-03 |
| [A-pc] | Anthropic, Prompt caching, https://platform.claude.com/docs/en/build-with-claude/prompt-caching | 2026-12-03 |
| [A-price] | Anthropic, Pricing (model table, long context, tool use system prompt), https://platform.claude.com/docs/en/about-claude/pricing | 2026-12-03 |
| [A-ptc] | Anthropic, Programmatic tool calling, https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling | 2026-12-03 |
| [A-mid] | Anthropic, Mid-conversation system messages, https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages | 2026-12-03 |
| [A-rn] | Anthropic, Release notes (2026-07-24, 2026-09-22, 2026-10-07 entries), https://platform.claude.com/docs/en/release-notes/overview | 2026-12-03 |
| [A-atu] | Anthropic Engineering, "Introducing advanced tool use", https://www.anthropic.com/engineering/advanced-tool-use | 2026-12-03 |
| [A-cem] | Anthropic Engineering, "Code execution with MCP", https://www.anthropic.com/engineering/code-execution-with-mcp | 2026-12-03 |
| [A-skills] | Anthropic Engineering, "Equipping agents for the real world with Agent Skills", https://www.anthropic.com/engineering/equipping-agents-for-the-real-world-with-agent-skills | 2026-12-03 |
| [A-ctx] | Anthropic Engineering, "Effective context engineering for AI agents", https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents | 2026-12-03 |
| [A-tools] | Anthropic Engineering, "Writing effective tools for agents", https://www.anthropic.com/engineering/writing-tools-for-agents | 2026-12-03 |
| [CF-1] | Cloudflare, "Code Mode: the better way to use MCP" (2025-09-26), https://blog.cloudflare.com/code-mode/ | 2026-12-03 |
| [CF-2] | Cloudflare, "Code Mode: give agents an entire API in 1,000 tokens" (2026-02-20), https://blog.cloudflare.com/code-mode-mcp/ | 2026-12-03 |
| [SDK] | AI SDK Anthropic provider page, https://ai-sdk.dev/providers/ai-sdk-providers/anthropic | 2026-12-03 |
| [BLTC] | Patel et al., "The Bitter Lesson of Tool Calling", arXiv 2608.06370, https://arxiv.org/html/2608.06370 | 2026-12-03 |
| [IFS] | Jaroslawicz et al., "How Many Instructions Can LLMs Follow at Once?", arXiv 2507.11538, https://arxiv.org/html/2507.11538 | 2026-12-03 |
| [CLH] | Du et al., "Context Length Alone Hurts LLM Performance Despite Perfect Retrieval", arXiv 2510.05381 (EMNLP 2025 Findings), https://arxiv.org/abs/2510.05381 | 2026-12-03 |
| [RAG-MCP] | Gan and Sun, "RAG-MCP", arXiv 2505.03275, https://arxiv.org/abs/2505.03275 | 2026-12-03 |
| [PRIOR] | `docs/research/code-mode-prior-art-opencode-pi-2026-11-19.md` (opencode and pi Code Mode catalogs) | 2026-12-03 |
| [REPO] | This repo at `017fab3df` | 2026-12-03 |
| [MEAS] | Measurements in this session: `packages/assistant/src/scripts/count-system-tool-tokens.ts`, plus throwaway `tsx` renders of `codeRunDescription` and `buildChatSystemPrompt(…, "code_run")` (deleted after the run) | 2026-12-03 |

"Token" in this file means the repo heuristic (characters / 4), unless the text says "real". The real Anthropic count was not available: the gateway rejected `count_tokens` [MEAS]. Anthropic says that Claude 4.7 and later models use a tokenizer that makes "approximately 30% more tokens for the same text" [A-price]. Thus the real numbers are probably 10-30% higher.

## 1. The question

How can we decrease the tokens that the tool definitions and the fixed prompt text add to each chat model call? The response quality must stay the same or become better.

## 2. Summary

- **About 11.8k tokens are fixed on each chat call** on the `code_run` path. The tools are 5.7k, the system prompt is 5.1k, the grounding is about 0.8k, and the Anthropic tool-use system prompt is 286 [MEAS], [A-price]. Section 3 has the receipts.
- **Money is not the problem.** At Haiku 5.5 prices, the fixed prefix costs about $0.00016 for each cached call and $0.003 for a cold 1-hour write [A-price]. A six-call turn spends less than $0.005 on it. Prod chat volume is low.
- **The real costs are attention, latency on a cold prefix, and the 100k price band.** A small model follows fewer instructions when more instructions compete [IFS]. Text that is not relevant decreases accuracy, even when it is only whitespace [CLH]. Haiku 5.5 bills a call over 100k prompt tokens at 5x for all of its tokens, cache reads too [A-price].
- **The biggest single item is the `system.code_run` index, not its prose.** The description is 17,478 characters. The prose is 2,056 (12%). The output types are about 11,100 (63%). One output type, `contacts.search`, carries a 2,226-character failure union of every integration slug and every tool name [MEAS].
- **The second item is the artifact design guide.** `ARTIFACT_DESIGN_PROMPT` is 4,974 characters (about 1,240 tokens) on every call. It only helps when the model writes a `pages` artifact. Prod made 0 artifacts in the 30 days to 2026-11-04 (memory `project_prod_usage_baseline_20261104`).
- **Tool count is not our problem.** Anthropic says that selection accuracy degrades past 30-50 tools [A-ts]. The `code_run` path sends five.
- **The top three options** (section 5): load the artifact design guide only when a `pages` artifact needs it (−1.2k to −1.4k tokens a call); render the shared failure type once and put a budget on the output types in the index, with a `describe()` host function for the rest (−0.5k with almost no risk, up to −2.5k with a measured risk); remove the read-path text that the system prompt and the `code_run` description both carry (−0.3k to −0.6k).

## 3. The measured baseline

### 3.1 The tools on the `code_run` path

Envelope bytes are `{ name, description, inputSchema }`, as `schema-budget.ts` measures them for the `runtime.tool_surface` span [MEAS].

| Tool | Bytes | Tokens | Description chars | Schema chars | Receipt |
| --- | ---: | ---: | ---: | ---: | --- |
| `system.code_run` | 18,364 | 4,589 | 17,478 | 200 | `packages/assistant/src/tool-runtime/code-mode/index-text.ts:43-136` |
| `system.ask_user` | 2,487 | 622 | 977 | 1,450 | `packages/assistant/src/tool-runtime/internal/tools/system.ts` (kernel) |
| `system.search_tools` | 1,133 | 284 | 721 | 350 | same file, kernel |
| `system.load_tool` | 599 | 150 | 279 | 261 | same file, kernel |
| `system.current_time` | 275 | 69 | 94 | 119 | same file, kernel |
| **Total** | **22,858** | **5,714** | | | |

The kernel read tools (`search_context`, `read_chat_history`, `read_user_context`, `web_search`) are not direct tools on this path. They are host functions inside `code_run` (ADR-0124 decision 1). `chat-turn.ts:497-500` adds `system.code_run` to each step.

### 3.2 The parts of the `system.code_run` description

The boot description lists all 20 host functions. A run lists only its callable reads (`codeRunIndexPaths`, `index-text.ts:29-35`; pinned in `surface-adapter.ts:177-191`). The measured 17.7k characters of the brief agree with the full list.

| Part | Chars | Tokens | Receipt |
| --- | ---: | ---: | --- |
| Prose: script rules, limits, error codes, MCP steps | 2,056 | 514 | `index-text.ts:94-131` |
| Index: one comment line plus one signature for each host function | 15,420 | 3,855 | `index-text.ts:63-92`, `:138-140` |
| of which output types (`Promise<…>`) | about 11,100 | about 2,780 | `guest-index.generated.ts` |

The largest index entries (comment plus signature, characters) [MEAS]:

| Host function | Entry | Output type |
| --- | ---: | ---: |
| `contacts.search` | 3,094 | 2,879 |
| `system.read_chat_history` | 1,589 | 1,325 |
| `system.read_user_context` | 1,216 | 856 |
| `system.list_instructions` | 1,212 | 1,028 |
| `vercel.request` | 916 | 574 |
| `system.corpus_search` | 699 | 481 |
| `mcp.inspect_tool` | 670 | 483 |
| 13 others | 6,024 | 3,485 |

`contacts.search` is the outlier. Its output type holds a `failures[].fix` union (`guest-index.generated.ts:10`). That union spells out every integration slug two times, and every tool name in a `change_setting` variant. It is about 2,226 characters [MEAS]. A script needs `failures[].code` and `message`. It does not need the shape of `fix`.

### 3.3 The system prompt on the `code_run` path

`buildChatSystemPrompt("", "", "", "code_run")` renders 20,465 characters. The direct path renders 19,074 [MEAS].

| Part | Chars | Tokens | Receipt |
| --- | ---: | ---: | --- |
| Charter: who, reach, decide, wall, act, honest, reply | 12,122 | 3,030 | `packages/assistant/src/chat/chat-turn.ts:141-193` |
| `CODE_RUN_READ_GUIDANCE` | 1,391 | 348 | `chat-turn.ts:210-217` |
| `ARTIFACT_SYSTEM_GUIDANCE` (edit rules) | 750 | 188 | `chat-turn.ts:199-204` |
| `ARTIFACT_DESIGN_PROMPT` (pages guide) | 4,974 | 1,244 | `packages/artifacts-design/src/prompt.ts:75`; added at `chat-turn.ts:237` |
| Default voice (`composeAgentInstructions`) | 1,229 | 307 | `@alfred/ai/voice` |
| Grounding: self-identity, evidence map, connected summary | not rendered here | about 800 (brief) | `chat-turn.ts:238`, `:505-510` |

### 3.4 Total for one call

| Part | Tokens |
| --- | ---: |
| Tool definitions | 5,714 |
| System prompt (static) | 5,116 |
| Grounding | about 800 |
| Anthropic tool-use system prompt, Haiku 5.5, `tool_choice` auto [A-price] | 286 (real) |
| **Fixed, before the transcript** | **about 11,900** |

The brief measured 22-25k input tokens for an average call and about six calls for a turn (about 108k input, 77k cached). Thus the fixed part is about half of a short call.

### 3.5 Facts about the code that limit the options

- The `pages` guide is the only conditional guide that is always on. The PDF document guide already loads only when it applies. `admitPdfDesignGuide` adds it one time as a user message when the selected artifact is a PDF (`packages/assistant/src/chat/chat-turn-state.ts:239-247`; the medium is read at `chat-turn.ts:413-424`). Commit `7fcbd8fec` moved it from the system prompt to the transcript.
- `system.append_artifact_page` already repeats the hard rules and the class list of the guide in its description (`system.ts:844-845`). `system.create_artifact` holds the choice between `document` and `pages` (`system.ts:831-832`). Thus the choice of medium does not need the guide.
- The read-path rules are in two places. `CODE_RUN_READ_GUIDANCE` (`chat-turn.ts:210-217`) and the `code_run` prose (`index-text.ts:113-129`) both teach `Promise.all` with 8 in flight, `mcp.read`, and the `needs_approval` exception. The charter also teaches the direct path (`search_tools`, then `load_tool` of `mcp.call`, `chat-turn.ts:152`).
- The lesson `.lessons/a-shorter-tool-workflow-ships-only-when-every-prose-site-stops-teaching-the-long-one.md` applies to each option. The model follows all the prose that it reads. Change every site that teaches a workflow in the same diff. Count the cost per request type, not per edited prompt.

## 4. Findings

### 4.1 Anthropic tool search, `defer_loading`, and our `search_tools` / `load_tool`

- Haiku 5.5 supports both tool search variants (`tool_search_tool_regex_20251119`, `tool_search_tool_bm25_20251119`) [A-ts].
- `defer_loading: true` keeps a tool out of the context until a search finds it. "You still send every tool’s full definition in the `tools` array on every request." The API adds a found tool as a `tool_reference` block in the conversation, so "the prefix is untouched, so prompt caching is preserved" [A-ts], [A-tc].
- Anthropic's guidance: use tool search at 10 or more tools or more than 10k tokens of definitions. Standard tool calls fit better with fewer than 10 tools. "Keep your 3–5 most frequently used tools non-deferred" [A-ts].
- Numbers: about 85% fewer tokens (77k to 8.7k). Opus 4 selection went from 49% to 74%, and Opus 4.5 from 79.5% to 88.1% [A-atu]. These numbers come from catalogs of 50 or more tools.
- A newer path is the mid-conversation tool change. A `tool_addition` block in a `role: "system"` message adds a tool without an edit of `tools`, and the cache holds. The `inline-tools-2026-09-15` beta can carry the full definition in the block [A-rn], [A-mid]. The 2026-07-24 note lists only Fable 5, Mythos 5, Opus 4.8, and Opus 5 for tool changes [A-rn]. The mid-conversation page lists Haiku 5.5 for system messages [A-mid]. Whether Haiku 5.5 takes tool changes is not confirmed.
- The AI SDK exposes `providerOptions.anthropic.deferLoading`, the tool search constructors, and `toolChanges` on a system message [SDK]. `docs/plans/provider-native-tool-loading-v1.md` already plans native loading. Slice 0 (the probe and fixtures) is done. Slices 1-3 are open.

**What this means for us.** Our eager set is five tools, so tool search gives little fixed saving: `search_tools` plus `load_tool` cost about 434 tokens. Its real value is elsewhere. Today a `load_tool` call changes the `tools` array. "Modifying tool definitions … invalidates the entire cache" [A-tc]. Thus each mid-run load rewrites the full prefix at 2x. `docs/research/time-awareness-cache-safe-2026-11-19.md` §2.2 found two such misses (20,541 and 9,671 tokens written) and named the tools array as the probable cause. Native loading also saves the model step between the search and the call. The Gemini fallback leg cannot use it. The plan already keeps that leg on the application loader.

### 4.2 Code Mode: how others keep the API description small

| Design | What the description holds | What the model gets on demand | Size | Source |
| --- | --- | --- | --- | --- |
| Cloudflare Code Mode v1 | The whole generated TypeScript API, with doc comments | Nothing | Not given | [CF-1] |
| Cloudflare API server | Two short tools, `search()` and `execute()` | The model writes code over the OpenAPI `spec` object. "The full OpenAPI spec never enters the model context." | About 1,000 tokens for the whole Cloudflare API. One task used 2 `search` and 2 `execute` calls. | [CF-2] |
| Anthropic "code execution with MCP" | A file tree, one TypeScript file for each tool | The agent reads only the files it needs, or calls `search_tools` with a detail level (name; name and description; full schema) | 150,000 to 2,000 tokens (98.7%) | [A-cem] |
| opencode | One line for each tool (signature plus first description line), inside a budget of about 2,000 tokens; each namespace shows its tool count | `search()` | 2,000 tokens | [PRIOR] |
| pi | TypeScript declarations by namespace, inside a 3,000-token budget; "(some tools not listed)" when cut | `searchTools()`, `describeTool()`, `describeNamespace()` | 3,000 tokens | [PRIOR] |
| Anthropic programmatic tool calling | Normal tool definitions with `allowed_callers` | Nothing extra | Normal | [A-ptc] |
| Alfred today | Prose, then every callable host function with its full input and output type | `mcp.list_tools`, `mcp.inspect_tool` for MCP only | About 4,370 tokens | [MEAS] |

Two facts pull in the other direction:

- Anthropic advises detail on outputs for code callers: "Provide detailed descriptions of your tool’s output format … The more detail you provide about the output schema, the better Claude can handle the response programmatically" [A-ptc].
- The small-model risk is in dependent chains. On BFCL v4, Haiku 4.5 chain accuracy fell from 88.5 (±8.8) with JSON calls to 73.1 (±11.7) with programmatic calls, n = 52. Overall it rose from 81.9 to 85.8 [BLTC]. In that study the typed stub module sits in the system prompt, and the chain ablation used 1.5x the input tokens of JSON [BLTC]. So the study does not show whether a shorter stub helps or hurts.

**Can the 17.5k-character description become a short index plus docs on demand?** Yes, in part:

1. **No information loss.** Render the shared failure type one time, as a named `type ToolFailure = { code: string; message: string; … }`, or render `fix` as `JsonValue`. Collapse long enum unions of slugs and tool names to `string`. This removes about 2.2k characters from `contacts.search` alone. It also stops the growth: each new integration or tool today grows every output type that carries `fix`.
2. **Budget, as opencode and pi do.** Keep the signature and input type for each host function. Keep full output types for the functions that chat uses most and for short types. Replace other output types with a named type, for example `Promise<ReadChatHistoryResult>`. Add a `describe(path)` host function that returns the full type. Output types are about 2,780 tokens. A budget of about 700 tokens saves about 2,000.
3. **Extra steps.** A script that needs an omitted type spends one more script step, unless it returns a sample first (ADR-0124 decision 2 already asks for this on untyped MCP tools). In the paired eval of 2026-11-18, a Haiku dependent-read case took 6 steps with Code Mode against 9 direct (`docs/plans/code-mode-object-handles-v1.md:311-312`). One more step on the first use in a thread costs about one call (about 20k cached tokens) and 2-4 s. It costs more than it saves on a single-lookup turn that needs the omitted type. It saves on every call of a turn that does not.

### 4.3 The prompt cache: what we cache now, and what the fixed prefix costs

**The layout now** (`packages/ai/src/request-projection.ts:78-129`):

| Order | Block | Breakpoint |
| --- | --- | --- |
| 1 | `tools` (sorted, `execute` removed) | On the last function tool (`:110-129`) |
| 2 | `system` (pinned for the run by `assertStableChatSystem`, `chat-turn.ts:513-527`) | On the system message (`:85-87`) |
| 3 | Transcript up to the previous tool burst | On that boundary (`:101-103`) |
| 4 | Last message | On the last message (`:104`) |

That is four breakpoints, the API maximum [A-pc]. The TTL is 1 hour unless a caller sets `cacheControl` (`packages/ai/src/agent.ts:169-172`).

**What breaks the cache.** Anthropic builds the prefix in the order `tools`, `system`, `messages`. A change in a tool definition invalidates all three levels [A-pc], [A-tc]. On our path, these things change the tools block:

- a `load_tool` or a `search_tools` activation in the middle of a run (section 4.1);
- a different set of carried-over tools at the start of a run (`thread-tool-carryover.ts`);
- a different pinned `code_run` index (`surface-adapter.ts:177-191`), when the callable reads change;
- a new build that changes any description.

The time line no longer breaks the cache. Chat keeps "now" in saved time notes (ADR-0130 decision 7; comment at `chat-turn.ts:225-226`). The probe in the time-awareness research found that the tools and system prefix is shared across threads (§2.2).

**What the fixed prefix costs.** Haiku 5.5 (prompts up to 100k tokens): base input $0.10/MTok, 1-hour write $0.20/MTok, read $0.01/MTok, output $0.50/MTok [A-price]. Take 11.9k heuristic tokens as about 15.5k real tokens (×1.3):

| Case | Cost of the fixed prefix |
| --- | ---: |
| One cached call | 15.5k × $0.01/M = $0.000155 |
| One cold call (1-hour write) | 15.5k × $0.20/M = $0.0031 |
| One six-call turn, cold first call | about $0.0039 |
| One six-call turn, warm | about $0.0009 |

Prod LLM spend was $2.92 in 30 days, and chat was about 20 prod messages in 45 days (memory `project_prod_usage_baseline_20261104`). Thus even a 50% cut of the fixed prefix saves cents a month. **Cost is not the bottleneck.**

**What is the bottleneck, then?**

1. **Attention and quality** (section 4.4). This is the main reason to cut.
2. **Latency on a cold prefix.** At this volume, the 1-hour cache is often cold at the start of a session. Then the first call prefills the full prefix. Anthropic says only that caching gives "improved time-to-first-token for long documents" [A-pc]. We have no Alfred number. Section 7 asks for one.
3. **The 100k price band.** "A request over the threshold pays the higher prices even when part of its prompt is a cache hit" [A-price]. Above 100k, every token costs 5x. Chat compaction starts at 85% of the effective window (`chat-request-pressure.ts:94`), which is about 836k on a 1M window. So calls between 100k and 836k pay 5x. The fixed prefix is about 15% of the 100k band. This is a side finding about compaction. It is not a reason to cut prompt text, and it is parked in section 7.

### 4.4 Quality evidence: does more fixed text hurt a Haiku-class model?

- **Tool count.** "Claude’s ability to pick the right tool degrades once you exceed 30–50 available tools" [A-ts]. RAG-MCP raised selection accuracy from 13.62% to 43.13% when it retrieved tools instead of listing all of them [RAG-MCP]. Our five tools are far below this zone. **Not our problem.**
- **Instruction count.** IFScale gave 20 models up to 500 simultaneous instructions. claude-3.5-haiku showed "exponential decay": 98.0% at 10 instructions, 78.0% at 50, 43.4% at 100. Later instructions failed more often (a primacy bias, ratio 2.15 at 50) [IFS]. Limits: the task is keyword inclusion, the model is an old Haiku, and each instruction applied to the output. Most of our rules do not apply to a given turn. Our static prompt has roughly 60-90 directive bullets and sentences. The artifact guide adds about 20 of them to every turn [MEAS, rough count].
- **Irrelevant length.** Accuracy dropped 13.9% to 85% as input grew, with perfect retrieval. The drop stayed "even when the irrelevant tokens are replaced with minimally distracting whitespace" [CLH]. Anthropic's own rule: "find the smallest set of high-signal tokens that maximize the likelihood of your desired outcome" [A-ctx].
- **Description quality beats description length.** "Even small refinements to tool descriptions can yield dramatic improvements" [A-tools]. Tool use examples raised complex-parameter accuracy from 72% to 90%, but they add tokens [A-atu]. So a cut that removes the wrong sentence can cost more than it saves.
- **Code Mode on small models** (section 4.2): the chain drop of Haiku 4.5 [BLTC]. On τ²-bench, programmatic calls "left scores unchanged and cost roughly 8 percent more" when each turn makes one or two sequential calls [A-ptc]. Prod chat is mostly single lookups (PR counts, instruction fixes). So the 4.4k-token `code_run` description is overhead on most prod turns.
- **No study measured Haiku 5.5** with a 12k fixed prefix against an 8k one. Our own eval must decide (section 6).

**Conclusion.** The evidence supports cuts that remove text that does not apply to the turn: conditional guides and duplicates. It does not support cuts to the charter rules that apply to every turn without an eval.

### 4.5 Conditional prompt parts: put the guide behind the tool that needs it

- **The pattern.** Agent Skills keep only the name and description of each skill in the system prompt. The model reads the full `SKILL.md` only when the skill applies. Material for a sub-case goes into a separate file that the model reads "only when filling out a form" [A-skills]. Tool search is the same "just-in-time retrieval principle" [A-ts], [A-ctx].
- **Where the guide can go.** Four placements, each cache-safe because each appends to the transcript:
  1. *In the `create_artifact` result* when the format is `pages`. The model writes the first page after this result, so the guide arrives in time. Risk: "These models [Sonnet 5.5 and Haiku 5.5] are trained to resist prompt injection through tool results" [A-mid]. They can treat instructions in a result as data.
  2. *As a mid-conversation `role: "system"` message.* Haiku 5.5 supports it, and "the cached prefix stays the same" [A-mid]. A system message has operator authority over a user message [A-mid]. Risk: Haiku 5.5 "can treat a system message placed right after a tool result as untrusted text and ignore it" [A-mid]. The Gemini fallback must accept it. `AlfredAgent` already sends system messages in the transcript (`allowSystemInMessages: true`, `packages/ai/src/agent.ts:155`).
  3. *As a user message*, the same way as the PDF guide today (`chat-turn-state.ts:239-247`). This is proven in production. It has user authority only.
  4. *In the description of the lazy `append_artifact_page` tool.* A part of the guide is there already (`system.ts:844-845`). The tool loads only on artifact turns. Risk: a longer lazy description costs tokens on each call of an artifact turn.
- **Pitfalls.**
  - Compaction can drop the guide from the transcript. A later revision turn then needs it again. The PDF path already re-admits its guide from the selected artifact's medium (`artifactDesignMedium`). Use the same trigger for `pages`.
  - The guide must not arrive two times in one run (`pdfDesignGuideAdmitted` is the model).
  - Every prose site must agree (the lesson). The charter line "build it as an artifact with system.create_artifact" (`chat-turn.ts:176`) stays. Nothing else in the charter teaches page HTML.
  - Today a new PDF on the first turn gets no PDF guide, because `admitPdfDesignGuide` reads only the selected artifact. Thus the first PDF page already depends on the tool description alone. No receipt shows if this hurts.

## 5. Options, ranked

The rank uses the token saving, the quality risk, and the size of the change. Savings are heuristic tokens on each chat call, and a turn has about six calls. None of these options needs a new theory: each removes text that does not apply, or text that repeats. Option 6 and the charter cut in section 7 need the owner first.

| Rank | Option | Saving per call | Quality risk | Proof (eval) |
| --- | --- | --- | --- | --- |
| 1 | **Load the `pages` design guide only when it applies.** Remove `ARTIFACT_DESIGN_PROMPT` from `buildChatSystemPrompt`. Admit it one time when `create_artifact` opens a `pages` artifact, and again when a selected artifact is `pages`, with the same mechanism as `admitPdfDesignGuide`. Move the four edit rules (`ARTIFACT_SYSTEM_GUIDANCE`) next to `update_artifact`, or behind the `<artifact_context>` block, which they explain. | −1,240 (guide); −1,430 with the edit rules. About 12% of the fixed prefix. | Low on non-artifact turns (0 artifacts in 30 days of prod). Low to medium on deck turns: the authority and the position of the guide change. | New private-repo case `artifact-pages`: a 5-slide deck and a one-page PDF ask, 3 runs each, before and after. Deterministic scorers: each page passes the artifacts validator (no `<html>`/`<script>`, no token overrides), uses `art-*` classes, has no overflow in the renderer. Then run the `harness-*` suites for no change on other turns. |
| 2a | **Render the shared failure type one time in the index.** Emit `ToolFailure` as one named type, or `fix` as `JsonValue`. Collapse enum unions of slugs and tool names to `string`. A change in the codegen only (`scripts/generate-code-mode-index.mjs`). | About −550 now. It also stops growth with each new integration. | Very low: a script reads `code` and `message`, not `fix`. | The compiler and `codeRunDescription`'s own index check (`index-text.ts:53-59`) prove the shape. Run `code-mode-read` and `code-mode-paired` (single lookup) one time to show no change. |
| 2b | **Put a budget on the index, and add `describe(path)`.** Keep each signature and input type. Keep full output types for the most-used and short ones, up to about 700 tokens. Name the rest (`Promise<ReadChatHistoryResult>`) and return the full type from a `describe()` host function. Say in the prose: "call `describe` before you read a field of a named type". | Up to −2,000 more (output types are about 2,780). | Medium. Haiku-class chains are the weak spot [BLTC]. A missed type costs one script step. | `code-mode-paired` on Haiku 5.5 at `medium`, all five case kinds, at least 3 runs, plus a new "dependent chain through a named type" case. Pass rule: the owner's rule from 2026-11-18 (quality equal, tokens and time at most +20%), and steps at most +1 on the first use in a thread. |
| 3 | **Remove the duplicate read-path text.** Keep the script rules in one place: the `code_run` description, which the model reads at the moment of use. Cut `CODE_RUN_READ_GUIDANCE` to the routing facts only (reads go in the script; writes, sub-agents, questions, artifacts, and approval-gated reads stay direct). On the `code_run` path, cut the direct-path loading text in the charter (`chat-turn.ts:152`) to the write case. | −300 to −600 | Low to medium. The lesson file shows that a missed prose site leaves the old workflow in prod. | `harness-*` suites, `boss-judgment`, and `code-mode-paired` (gated read and fan-out). Count `needs_approval` refusals and direct-read refusals in `api_call_log` and the dispatch spans: they must not grow. |
| 4 | **Native deferred loading for the lazy tools** (slices 1-3 of `docs/plans/provider-native-tool-loading-v1.md`), or a `tool_addition` block when Haiku 5.5 accepts it. | Small fixed saving (about −430 for `search_tools` + `load_tool`, minus the tool search system text). The large saving is one full-prefix rewrite (about 20k tokens at 2x) and one model step for each mid-run load. | Medium. Two loaders while the Gemini leg stays on the application loader. The search ranks differently from ours. | Probe again for Haiku 5.5 (the Slice 0 fixtures used `claude-sonnet-4-6`). Then `tool-selection-bloat`, `code-mode-paired` (gated read), and the cache read ratio for each run in `api_call_log`. |
| 5 | **Shorten the `ask_user` input schema.** The schema is 1,450 characters, more than the description. | About −150 to −250 | Low | `harness-*` cases that ask a question; the card must still render. |
| 6 | **Not recommended now: Anthropic programmatic tool calling instead of our sandbox.** | Same index cost, or more | High | Not applicable. It is not ZDR-eligible, it runs in Anthropic containers, it cannot call MCP connector tools, and it does not work on the Gemini leg [A-ptc]. It also reverses ADR-0124 and ADR-0087. |

**Totals.** Options 1, 2a, and 3 together save about 2.2k-2.6k tokens a call (about 20% of the fixed prefix), or 13k-16k input tokens on a six-call turn. With option 2b, the total is about 4.2k-4.6k a call (about 37%). These are heuristic numbers. The real numbers are probably 10-30% higher.

## 6. How to measure: the eval and the receipts

- **The gate** is the owner's run of the private suites before and after each slice (ADR-0133 decision 5). The suites live in `packages/assistant/evals/`, a clone of `99Yash/alfred-evals`.
- **The clone is not complete in its working tree.** Its `HEAD` tracks `code-mode-paired.eval.ts`, `code-mode-read.eval.ts`, `tool-selection-bloat.eval.ts`, `boss-judgment.eval.ts`, and others. They show as deleted in the working tree (`git status` in that clone). Restore them before you measure. This research did not touch them.
- **No eval covers artifacts.** Option 1 needs a new case first.
- **Real token counts.** `count-system-tool-tokens.ts` prints real `count_tokens` numbers when the gateway accepts the call. Today it rejects it. A version that also counts the rendered system prompt would give the real fixed prefix in one command.
- **The per-call receipt** is already recorded: `api_call_log.input_tokens`, `cached_input_tokens`, and `cache_write_input_tokens` for each call, grouped by `run_id`. `runtime.tool_surface` records the schema tokens. Compare the median first-call input and the cache read ratio before and after.

## 7. Open questions

1. **Latency.** What is the time to first token of a cold chat call against a warm one, on prod? If the difference is small, option 4's value is mainly the saved step, not the cache.
2. **Does Haiku 5.5 accept `tool_addition`?** The release note does not list it for tool changes [A-rn]. The mid-conversation page lists it for system messages [A-mid]. A one-call probe settles it.
3. **Which placement does the owner want for a conditional guide:** a tool result, a mid-conversation system message, or a user message (section 4.5)? This decision also applies to the next conditional guide. It is a theory question for the prompt layout, so the owner settles it before the first slice.
4. **The charter (12.1k characters).** About half of it is research-escalation guidance with quoted user phrases (`chat-turn.ts:157-167`). The owner's rule "principles over exemplars" points to a shorter charter. ADR-0077 owns the charter, so this needs the owner and an eval. It is not part of the options above.
5. **`system.list_todos` in the index.** Prod has `feature.action_items = false`. If the run cannot call it, the pinned index already omits it. If it can, it costs about 150 tokens for a feature that is off.
6. **Parked side thread: the 100k price band.** Haiku 5.5 bills all tokens of a call over 100k prompt tokens at 5x, cache reads too [A-price]. Chat compaction starts near 836k. Does chat want a compaction trigger at the 100k band? This is a compaction question, not a prompt question.
