# Product flow: the verified theory

This document records how Alfred works as a product, flow by flow. The owner states a model. The code and production then confirm or correct it. Update a section in place when a flow changes. Do not add a changelog.

Each section has three parts: the owner's model, the verified model, and the known gaps. File references are relative to `packages/` unless a different root is given.

Last verified: 2026-10-20 at `fd13e6427`. A section or a part that names a different commit was verified at that commit.

---

## 1. Cold start (research about the user)

**Owner's model.** After sign-in, Alfred researches the user from email and from each connected integration.

**Verified model.**

- Sign-in does not start research. The Google _integration_ connect starts it (`http/src/connections/google-routes.ts:273-314`, then `publishGoogleCallbackCompleted`). This flow is separate from the Better Auth Google sign-in.
- The research is web-only. The inputs are the user name, the email address and its domain, and the credential label. Alfred does not read the mailbox or the calendar for this step. The search engine is grounded Gemini web search (`assistant/src/knowledge/web-search.ts:102`).
- Steps: gather-signals → seed → research-aspects → synthesis → extract-facts → persist (`assistant/src/knowledge/cold-start/cold-start-research.ts`).
- Writes: `user_facts` agent claims (`producer.pipeline='cold-start'`, `proposed` until the user confirms them, ADR-0123) that cite the pages of the run, and one `memory_chunks` row (`kind='cold_start_research'`).
- The run occurs one time for each user. `dedupKey: () => 'cold-start'` and `agent_runs_dedup_key_idx` block a second run.

**Where mail reaches memory instead.** The `memory-extraction` cron (03:00 daily, last 7 days, max 20 documents) and the 8-message `gmail.ingest_recent` triage that the Google connect also starts.

**Gaps.**

- A new integration (GitHub and others) does not start research.
- Gmail and Calendar content are not research inputs (planned v2.1, not built).
- Alfred cannot do the research again without a manual cancel of the old run.

---

## 2. Action items (todos)

**Owner's model.** Alfred mints action items from Gmail only. Extension to other integrations is necessary but adds duplicates.

**Verified model.** Partly correct.

| Producer                                                                                                                                                 | Trigger                                                    | Live                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | --------------------------------- |
| Email triage, `suggestTodo` from the classify step (`assistant/src/triage/workflow-operations.ts:521-541`, decision in `triage/todo-decision.ts:73-121`) | `gmail.message_received`                                   | Yes. The only automatic producer. |
| `system.suggest_todo` tool (`tool-runtime/internal/tools/system.ts:606`)                                                                                 | Chat, sub-agent, or user workflow, when the model calls it | Yes, on demand                    |
| User, in the UI (`http/src/sync/write/todos.ts:23`)                                                                                                      | Replicache mutator                                         | Yes                               |
| GitHub notifications poller (ADR-0052)                                                                                                                   | none                                                       | Not built                         |

**Deduplication today.** `suggestTodo` (`assistant/src/tasks/suggest.ts:51`) takes a per-user advisory lock and compares source refs `(provider, kind, id)` (`contracts/src/todos.ts:73`). A shared ref merges into the live todo. A todo resolved in the last 30 days suppresses a new one with the same identity ref. Gmail todos also carry a loop ref from the subject, for example `github:pull_request:owner/repo#N` (`contracts/src/loop-key.ts:130`).

**Closure today.** The ADR-0115 attribution record on each todo write (`todos.attribution`) and the append-only `todo_events` table (ADR-0107, ADR-0115) are built. The live closers are Gmail-only: a user reply dismisses `suggested` todos (`triage/workflow-operations.ts:585`), and a payment receipt closes its payment todo (`tasks/payment-reconciler.ts:95`).

**Gaps.**

- Object state does not touch todos. A merged PR does not close its todo.
- The ADR-0092 referent identity (`knowledge/referent-identity.ts`) was deleted (2026-11-15, ADR-0122 decision 3c); it had no production caller.
- `todos` has no unique index.
- A second producer from a non-Gmail source needs the same source-ref scheme, or duplicates will occur.

---

## 3. Email tagging (triage)

The target model is [`triage.md`](./triage.md) (ADR-0121, proposed). This section records the built flow.

**Owner's model.** Alfred tags each email as fast as possible and updates the tag from the thread messages. The thread update is not accurate. Standing instructions are not fully respected. The flow is possibly too complex and the context too large.

**Verified model.**

1. Gmail push or poll → `persistMessage` (`connections/ingestion/gmail-ingest.ts:266`) → `documents` row → `gmail.documents_ingested`.
2. One `gmail.message_received` event for each inbound document. A user reply emits the event again on the newest inbound message, with `force` (`runtime/adapters/gmail-ingested-consumers.ts:299`).
3. Classify (`triage/workflow-operations.ts:107`): gather observations (`:892`) → model pass on `route("cheap")` (`classifyEmail`, `triage/classify.ts:889`) → optional second pass on a conflict → deterministic floors (`triage/floors/index.ts`: override → sender kind → meeting, then standing). Before the model, the step skips mail outside the triage scope (`triage/scope.ts`: spam, no `INBOX`, the Social, Promotions, or Forums tab, mail to yourself).
4. `upsertTriage` (`triage/store.ts:123`) writes one `email_triage` row for each thread, under a thread lock. A user override (`source='user'`) is never overwritten.
5. Todo decision → Gmail label (`triage/tags.ts:74`) → document ask → close-loop todos.

**Thread re-tag.** Each new inbound message classifies the whole thread again and overwrites the row. The model sees the new message body (6,000 chars) and at most 6 earlier snippets of 220 chars (`triage/thread-state.ts:73`). An open ask older than that is invisible. No thread state machine exists. "Immutable category" (ADR-0048, ADR-0064) only means that briefings and integrations do not rewrite the tag.

**Standing instructions.** The only stored shape is `action: "suppress"` with a `sender_email` or `sender_domain` target (`contracts/src/standing-instructions.ts`). Every row reads as a v2 instruction (ADR-0113). Since triage slice 4a no code applies the stored effects. The model gets every active instruction in the user's words, with its date, oldest first (`knowledge/instructions-in-words.ts`), and weighs it as evidence. The briefing composer gets the same list.

**Gaps (standing instructions).**

- Every active instruction goes to the model on every call. How to bound the list as it grows is open (owner, 2026-11-22).
- An instruction that names one person is not resolved to an address, and no code applies it (slice 4b).
- A new instruction does not re-tag existing threads (slice 4c).

**Prompt size.** The static system prompt is about 42,400 chars (about 10.6K tokens). Rule 16 (the todo rubric) is about 9,600 chars of it. The dynamic part is typically 2-9K chars. Thus about 80% of each request is the fixed rubric. To / Cc and Subject are not bounded.

**Production latency.** See section 6.

---

## 4. Briefings and object state

**Owner's model.** Briefings use activity across integrations. Integration state objects tell if an item has a lifecycle to update, mostly at briefing time. The agent can also query at runtime as a final check.

**Verified model.** The concept exists as **object-state memory** (ADR-0062, ADR-0103, ADR-0109).

- **State in.** Reducers keep the state current all the time, not only at briefing time. Push: GitHub App webhooks (which also carry Vercel) and Sentry, through `objectStateStore.applyEvent` (`assistant/src/connections/object-state/store.ts:341`). Pull: verified pulls at each briefing gather for Railway and Vercel, plus approved MCP health reads.
- **Tables.** `integration_objects`, `integration_object_keys`, `integration_object_pulls`, `event_receipts`.
- **Registry.** `INTEGRATION_OBJECT_DEFS` (`contracts/src/integration-objects.ts:334-539`). Each kind declares `closesAskOn`, `closesAskFrom` (`stored_projection` or `live_confirmation`), `absorbing`, and `identity`.
- **Closure decision.** Code decides during gather, before the model runs: `verifyLoops` (`assistant/src/knowledge/loops.ts`) resolves the stored `email_interpretation` keys, uses the stored state as the verdict, and reads live only when the state is ambiguous (ADR-0120). Then `dropClosedLoops` (`assistant/src/briefings/gather.ts`) drops a mail only when every thing that it points to is `closed`. A Railway target closes only after a live read of this run. A verified-pull fold of this run counts as that read.
- **Workflow.** `gather` → `compose` → `send` (`briefings/daily-briefing.ts`). The morning briefing and the evening recap are two workflow rows from one definition, and `workflows.tick` starts both (2026-12-22). A quiet cron morning is suppressed before compose, with no model call.
- **What the composing model can read.** `list_loops` returns the loop verdicts that gather computed. `get_day_shape` is the only read at call time. No tool can close a loop.
- **Final check.** A deterministic open-ask guard (`briefings/open-ask-guard.ts:66`) runs after compose and again at send. It only checks GitHub PR URLs. It is not an agent query.

**Provider status.**

| Provider   | Status                                                                                   |
| ---------- | ---------------------------------------------------------------------------------------- |
| GitHub PRs | Works                                                                                    |
| GitHub CI  | Works. Receipts since 2026-11-26, when the App got the Checks permission (ADR-0134).    |
| Railway    | Works (pull only)                                                                        |
| Vercel     | Writer works. No kind can close a loop.                                                  |
| Sentry     | Reducer exists. No issue alert in production yet.                                        |
| MCP health | Writer exists. No approved mapping.                                                      |

**The runtime agent check.** This is the ADR-0109 runtime closure verifier: the model selects reads and cites values, and code checks identity, time, and state. It is designed and deferred. The trigger to build it is the `[briefing.gather] soft-edge loops with no hard edge` log line (`briefings/gather.ts:415-442`). The 2026-10-20 replay found 35 such loops: 23 have no object state, and 12 are GitHub CI mails blocked by the Checks permission. The App has that permission since 2026-11-26 (ADR-0134).

**Who did it.** Before the composer reports an access notice as a risk, it finds who did the act, from the known acts, the activity record, and its Code Mode reads. Triage does not do this check, because a check at run time makes each label slow (owner, 2027-01-01; [triage.md § Known acts](./triage.md#known-acts)). The briefing request lists the known acts of the window (#2061).

**Gaps.**

- Object state feeds briefings and chat (`alfred.record.find`) only. Triage and todos do not read it.
- The open-ask guard covers GitHub PRs only.
- The `projectReceipt` half of ADR-0103 is not built.

### 4.1 What a briefing says

Settled by the owner, 2027-01-01. The job: the user reads it at the door and knows what to do, what is finished, and what Alfred cannot see. The worst error is a pressing thing that the briefing leaves out. The second is a briefing that the user stops reading, because it repeats, doubts, or reports work that is over.

1. **The order is fixed.** What is pressing comes first. Then comes what the user got done. Then comes a connected service that cannot do its job. Weather is last, in its own paragraph. A person who is not technical understands each word. So the briefing has no hash, id, branch name, IP address, or permission name.
2. **140 words at most.** A quiet day gets two or three sentences. Code counts the words and asks for a shorter draft. A draft that stays a little too long still goes out.
3. **What is settled stays out.** An item that the user just did, paid, or approved is over. Its receipt or notice is not news, and it does not come back as a thing to do or to check. Finished work is a different thing, and rule 5 gives it a place.
4. **Silence proves nothing where Alfred cannot see the answer.** The user can answer a LinkedIn message, a call, or a chat in another app, and no source shows it to Alfred. Then silence does not show that the user owes something. The briefing mentions such a message one time, when it is new, and again only if the person writes again. One exception exists: when its stated deadline is near, the one reminder of [ADR-0139 decision 10](../decisions/ADR-0139-the-unit-is-the-ask-and-evidence-joins-it-by-a-ladder.md) can name it. With no stated deadline, no reminder brings it back. This is a rule for each such source, not a list of senders.
5. **Finished work is acknowledged by default.** The briefing says what is different now, not which change merged. A standing instruction can turn this off.
6. **A failed read is as loud as its stakes.** When little depends on it (the weather, a hazard feed), it gets about eight words at most. When much depends on it (money, a deadline, safety today), the briefing says what is at risk and suggests a step.
7. **Importance is the cost to the user, not the volume of the mail.** Cleanup with no deadline, in a project that the user no longer works on, stays out. A stated day on which something stops, pauses, or is deleted is a deadline, so it gets one short mention, also in an old project. Small signs that build up can matter more than one loud mail: a bill that climbs, a second warning, or an old mail with a deadline that is now close. A label such as `fyi` does not settle it.
8. **A broken access names who can fix it.** The access check of [harness.md decision 33](./harness.md#2-owner-decisions-2026-12-02-to-2027-01-01) has four results, and the briefing says only what its result needs.

The model judges what is pressing, settled, or idle (principle 4). Code owns the word limit, the ask record, and the facts of the request. One model gathers, and a stronger model writes the final text from the same transcript ([ADR-0077](../decisions/ADR-0077-interactive-chat-tier-table-and-boss-charter.md), amendment 2027-01-01).

---

## 5. Chat (the boss agent)

**Owner's model.** Not stated yet as a whole. On 2026-10-22 the owner asked for the verified model first.

- **The reply text is not checked for source claims** (owner decision, 2026-11-13). Alfred follows the Dimension model. The prompt tells the model to describe outcomes and not mechanisms (`chat-turn.ts:170`), so a reply has no "I used MCP" claim to check. The tool cards show the user which source each answer came from. Dimension never checks or regenerates a final reply (`-dimension-ai-ai/apps/agent/agent/boss/main.py:733-740`). The regex guard `false_provenance` was removed because it read quoted data as a claim. A quoted PR title made one local run regenerate 41 times. A guard that checks a code fact, such as a failed write, can stay. It must note each fact one time, so it cannot loop.

**Verified model** (at `1ec1f0082`).

1. **Send.** The web app writes the user message through Replicache (`http/src/sync/write/chat.ts:31`). Then it posts `/api/chat/threads/:threadId/turn` (`http/src/chat.ts:109`). The route is transport only.
2. **Admission** (`assistant/src/chat/turn-admission.ts:214`). One transaction writes the message, the attachments, the title seed, and one `agent_runs` row with the dedup key `chat:<userMessageId>`. A thread runs one turn at a time. A second message during a turn gets `busy` (`:113`). Then the run goes on the queue.
3. **Transcript.** The worker reads only `role` and `content` of each thread message (`chat-turn.ts:995`). A large thread puts its older messages into a summary (`chat/compaction/chat-context-assembly.ts:24`). The tool calls and tool results of earlier turns are not in the transcript. Only `alfred.record.get` can get them back.
4. **Prompt.** A fixed charter (`chat-turn.ts:132`), then the artifact rules, then the self-identity block with the evidence map (`knowledge/evidence-map.ts`, pinned in run state) and the summary of connected integrations (`:196`). The prompt holds no date and time, so the cached prefix stays stable. The turn context of a user message holds values: a time note or none, and an artifact reference. After the final replay window is set, the projection renders them after the user's text (ADR-0130 amendments (f) and (g)). Alfred injects nothing about the user: no facts, no standing instructions, no todos, no recent briefing. The model must call a tool to get them.
5. **Tools.** Each run starts with a kernel of 8 tools: `search_tools`, `load_tool`, `current_time`, `record.get`, `ask_user`, `read_user_context`, `web_search`, and `record.find`. `spawn_sub_agent` is lazy (ADR-0130 amendment (i)). A user message carries no time, except at the first message, after a pause, or on a new local date, so the model calls `current_time` when the answer depends on now (ADR-0130 amendment (f)). The run adds the tools that the previous turn on the thread loaded (`chat/thread-tool-carryover.ts`). It also adds a deterministic preload from the latest user message. Other tools need `search_tools` and then `load_tool`. **Since ADR-0124 (amendment (c), 2026-11-19), the kernel also carries `system.code_run` and `system.load_result`, and chat reads are on by default through scripts:** a confirmed structured read with no approval routes to a host call inside `code_run` (`tool-runtime/read-route`, `internal/tools/code-run.ts`); writes, binary reads, and reads that wait for approval stay direct, and a direct read call is refused in a code_run run (`execution/finalize-guards.ts:245`).
6. **Model.** `route(tier)` (`chat-turn.ts:430`). Auto (`standard`) is `gpt-6-luna` at `medium` reasoning. Deep is the same model at `xhigh` (`max` for OpenAI). Both fall back to `gemini-3.8-flash` (`ai/src/provider.ts:78-88`). The loop has two steps: `chat-turn` (the model) and `dispatch-tools`. The step cap is 40 for standard and 60 for deep (`execution/workflows/turn-budgets.ts:12`). At the cap, the model answers one more time with no tools.
7. **Approval.** Each call writes an `action_stagings` row, except for 7 fast-path tools. No join tool exists since ADR-0130 amendment (i). The rule is `policyMode === "gated" || riskTier === "high"` (`tool-runtime/approval-rule.ts:17`, called from `tool-runtime/internal/dispatch/pipeline.ts:706`). `system.*` tools are always `autonomy` (`action-policies/resolve.ts:104`). For other tools the order is: tool override, integration mode, user default. The signup default is `gated`, and the seed sets only `system` to `autonomy` (`action-policies/index.ts:31`). So in Review mode, a read such as `contacts.search` also waits for approval. An approval parks the run. It expires after 24 hours (`contracts/src/runtime.ts:10`).
8. **Sub-agents.** `spawn_sub_agent` starts a child run with the same tools, but the child cannot spawn. The model has no await tool. Before the boss's final answer, the runtime parks on each running child and gives the boss each finished result as a note (`joinSpawnedChildren`, ADR-0073, ADR-0130 amendment (i)). The note keeps the child's output in its own `<sub_agent_result>` block, bounded by decision 5. Each child has one wait deadline: its spawn time plus 6 minutes.
9. **Reply.** Text and tool cards stream over SSE (`chat.delta`, `chat.tool`). At the end the worker writes the assistant `chat_messages` row (`chat/chat-turn-closure.ts:355`). Then it starts three jobs and does not wait for them: memory capture, compaction, and the title (`:327`).

**The record.find card line** (owner decision, 2026-12-11). The card of an `alfred.record.find` call shows one line, not the raw JSON of the result.

- **The code line comes first.** Code writes it from the facts of the result, for example "7 results · documents, chat · 3 left out" or "4 matches in the chat". It costs no wait and no model call. The facts are numbers and a short object of source ids with counts (`sources`, `matchCount`), because the lossy tool preview cuts strings and lists, but not numbers. `recordFindCodeLine` in `@alfred/contracts` is the one reader, for the web card and the shared page.
- **The model line comes after the turn.** The tool result goes back to the agent loop at once. The dispatch step saves the facts and at most 3,000 characters of snippets in the run state. When the turn closes, the closure starts `writeRecordFindCardLines` and does not wait for it, as it does for the title. One call on the `cardLine` route (Gemini 2.5 Flash Lite, then Claude Haiku 5.5) writes the line. One atomic update writes it into the stored tool call as `cardLine`, and a Replicache poke replaces the code line on the card. A reload shows it. The mechanism is in process, as for the title: if the server stops before the call ends, the card keeps the code line.
- **Every guard falls back to the code line.** The snippets go in an `<untrusted>` element, and the prompt has `UNTRUSTED_TEXT_RULE`. `cleanCardLine` removes each URL, markdown mark, and HTML tag, collapses whitespace, cuts the line to 90 characters, and refuses an empty line. The call has a 3-second deadline and no retry loop, and `api_call_log` meters it. A timeout, a provider error, or a bad line logs a warning with no snippet text. The web shows the line as text, never as a link or markdown.
- **Only a live chat turn of the boss calls the model.** A background run, a workflow run, and a sub-agent keep the code line (`recordFindCardLineInput`).
- **A shared thread shows only the code line.** The snapshot computes the code line from the stored preview and never copies the model line, because a model wrote it from private snippets ([ADR-0102 amendment 2026-12-11](../decisions/ADR-0102-a-shared-thread-is-a-redacted-snapshot-not-a-visibility-flag.md#amendment-2026-12-11--a-recordfind-card-publishes-its-code-line-never-its-model-line)).

**Memory from chat.**

- `CHAT_MEMORY_CAPTURE_ENABLED` is off by default (`env/src/server.ts:305`). When it is on, a job runs 12 minutes after the thread goes quiet. The job extracts propositions, but it writes nothing (`chat/chat-memory-capture.ts:235`, `TODO(#399)`).
- The only chat tool that writes memory is `system.remember`, and it stores only a standing instruction about mail (ADR-0113): the user's words, a scope that triage matches by meaning, the senders the words name, and the chosen effects. When the words are the user's own, it stores at once. Else the user confirms it on a card, also under full autonomy (ADR-0136). The other memory tools list, edit, or forget those instructions. So Alfred does not keep "I prefer morning meetings" or "I am on X this week".

**What chat can read** (the todo tools verified 2026-10-31 at `4b9b0d256`).

- `read_user_context` (`knowledge/user-context.ts:285`): profile, the Note statements that hold, the proposals in `user_facts` with a label, the legacy `entities` and their relations, and recent memory.
- `record.find` (`context-search/default-sources.ts:13`): documents, memory chunks, object state, and Drive.
- `system.list_todos` (`tool-runtime/internal/tools/system.ts:620`, task `tasks/list.ts:46`), after a load: the user's todos with their ids. The default filter is the live todos, `suggested` and `open` (`:49-50`). The limit is 20 by default and 50 at most (`contracts/src/tool-schemas.ts:1599`).
- `system.resolve_todo` with kind `todo_ids` (`system.ts:645`, task `tasks/resolve.ts:282`) dismisses the todos that chat chose by id, for example from `system.list_todos`. The write changes only the live todos of the user. The result is `dismissed` if the write changed one or more todos, `not_live` if it changed none and one or more ids are todos of the user that are not live, and `not_found` if no id is a todo of the user (`:326-332`). Each id that did not change is under `skipped`, with its reason.
- The provider tools, after a load.
- No tool reads past briefings or triage tags. A search for `briefing` and `email_triage` in `context-search/` and `knowledge/user-context.ts` finds nothing.

**Gaps.**

- Chat cannot see two things that the other flows produce: briefings and triage tags. `system.list_todos` reads the todos, but it is not in the kernel. A run gets it only from the preload, the carryover, or `search_tools` and `load_tool`.
- Chat memory capture writes nothing. From chat, only a sender suppression persists. This is the main gap of the standing-instructions vision ("say it in chat, and Alfred keeps it").
- `read_user_context` reads the legacy `entities`, not `entity_nodes` (see `context-graph.md`, point 1).
- The prompt says "Write actions … are gated" (`chat-turn.ts:165`). The policy gates every non-system call in Review mode, reads too. The prompt and the policy do not agree.
- The results of earlier turns leave the transcript. A follow-up must fetch them again.
- Alfred cannot send a message outside a turn. The prompt tells the model not to promise a follow-up.

---

## 6. Production measurements

### Triage, 2026-10-13 to 2026-10-20 (Langfuse, 196 traces)

Method: traces tagged `role:triage`, generations `triage.classify` and `triage.classify.second_pass`, read through `/api/public/v2/observations`. The clock starts at the worker lease, not at Gmail ingest.

| Measure                                         | p50    | p90    | max   |
| ----------------------------------------------- | ------ | ------ | ----- |
| Whole run                                       | 4.9 s  | 6.1 s  | 7.6 s |
| `classify` step                                 | 3.1 s  | 4.4 s  | 5.7 s |
| `apply-label` step (Gmail label calls, no span) | 1.6 s  | 2.2 s  | 2.9 s |
| Queue wait between steps                        | 0.02 s | 0.03 s | 0.1 s |

- Model: `gemini-2.5-flash-lite` for all calls. Input about 11.9K tokens (p90 13.8K) for an output of about 115 tokens.
- The first call usually has no cached input. Its p50 latency (2.84 s) is longer than the 2.5 s hedge delay, so the hedge call starts in 78% of runs and wins in 2%.
- A second pass runs in 10% of runs. It causes most of the slowest runs.
- Errors: 4 schema mismatches (2 runs), 1 "user location is not supported" (the server runs in the Railway Southeast Asia region), 1 aborted hedge call that Langfuse shows as an error.
- Cost for 7 days: $0.22.
