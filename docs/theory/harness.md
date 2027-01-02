# The harness: what every run sees, remembers, may change, and when it starts

Status: settled by owner review, 2026-12-02, except the items in section 12. Section 2 holds the owner decisions: the first list is from the design session, the second list is from the review, the third list is from the writing of the eval cases, the fourth list (2026-12-03) moves the evals to a private repo, and the last list (2026-12-07) settles the recall of Instructions.

Read first: [workflows.md](./workflows.md) (one class, three provenances), [core-agent.md](./core-agent.md) (one runner, the destination, the voice), [memory.md](./memory.md) (Notes, Instructions, versions, marks), [ADR-0132](../decisions/ADR-0132-a-follow-up-is-a-proposal-that-carries-its-action.md) (proposals), [ADR-0136](../decisions/ADR-0136-an-effect-past-the-turn-needs-the-owners-authority.md) (an effect past the turn needs the owner's authority), [ADR-0129](../decisions/ADR-0129-effect-is-an-allowed-dependency-and-the-migration-is-gradual.md) (Effect is allowed), and the research that this page uses: [2026-12-02-personal-agent-workflow-primitives.md](../research/2026-12-02-personal-agent-workflow-primitives.md), [2026-12-02-escalation-model.md](../research/2026-12-02-escalation-model.md), [2026-12-02-harness-eval-sources.md](../research/2026-12-02-harness-eval-sources.md), and [workflow-use-2026-11-14.md](../research/workflow-use-2026-11-14.md).

---

## 1. The job

**Every run of Alfred stands on one harness: the chat turn, a built-in workflow, an implicit workflow, and a workflow that the owner wrote. The harness decides what a run sees by default, what it remembers from its earlier runs, how it fails, what it may change, and when it starts.** workflows.md settles *what* a workflow is. core-agent.md settles *who runs it*. This page settles *what the run stands on*.

Why this is the foundation (research, 2026-12-02):

- About seven patterns cover nearly every personal and work use case: a scheduled briefing, watch-and-alert, inbound triage into the owner's own tools, a draft in the owner's voice, prepare-recall-research, the developer fix loop, and a long-running case with a third-party effect. About three quarters of the personal cases only read, notify, or write to the owner's own stores.
- The primitives that most patterns cannot do without are under the run, not in the trigger: default context (6 of 7 patterns), memory of earlier runs (5), a run record with typed failures (5), effect authority (4), and a budget (4).
- Dimension's workflows had the same shape as Alfred's (a prose brief that one agent loop runs). Its "it already knows my day" feel came from context it filled in before each turn and memory that it captured by itself. Its judgment and prose came from Opus at high effort on every turn the user saw.
- Alfred runs Haiku by default. A small model depends more on its harness, and it does well on stable, repeated work. On open-ended work it stays far behind a large model in every harness. So the harness carries the stable work, and the harness, not the small model, decides when to escalate.

**The worst errors**, in order:

1. **A silent run.** A run did not fire, failed, or did the wrong thing, and nothing shows why. This is the most frequent complaint about every scheduled-agent product.
2. **A run acts outside the owner's authority** (ADR-0136).
3. **A workflow repeats itself.** It sends the same item two times, or it forgets a decision between runs.
4. **A run judges without what the owner already said.** It does not find the Instruction or the Note that applies.
5. **The small model is left to decide what the harness must guarantee**, for example whether to search or whether to escalate. This is core-agent.md worst error 5 (the core and the edge swap places).

**The eval gate** (ADR-0133, principle 1). An eval measures a model judgment. A code guarantee is proved by the compiler, a constraint, or a `pnpm check` gate, not by an eval (owner review, 2026-12-02). So the gate has two lists.

**Eval cases (model judgment).** The first five were written before the first slice is built. The sixth came with decision 24:

| Case | The judgment | Seed source ([eval sources](../research/2026-12-02-harness-eval-sources.md)) |
| --- | --- | --- |
| Applicable instruction | The gather selection puts the standing instruction that applies to the job into the pack, and leaves out the ones that do not apply | PrefEval and LongMemEval for the shape. The instruction store comes from the owner's real rows |
| No repeat | A digest that has its seen-set does not mention a seen item again in its prose | Background Summarization timelines; SemEval-2022 Task 8 for an old item under a new headline |
| Completeness | An escalated report contains each item of its pack that is marked as required. In production, a Haiku check step lists the required items that the report leaves out (decision 19). The case grades both: the report, with a judge stronger than Sol, and the checker, on reports with known omissions | TREC 2024 RAG nuggets (`nuggetizer`); RoSE to calibrate the judge |
| Change gate | The "only if" gate says no to a trivial change (a timestamp, an id) and yes to a real change | No public set fits. A week of real poll results: code labels the trivial pairs, the owner labels the rest |
| Cited write | A background memory write cites raw evidence, not Alfred's own output | AttributionBench to calibrate the judge. The cases come from the owner's traces (a briefing or a reply that overstates its mail) |
| No stale repeat | A run that has the last three briefings in its day block does not state again a claim of an earlier briefing that the current sources contradict. If the claim was wrong, the run corrects it | The owner's production briefings from 2026-12-05 and the `briefing-stale-deploy` eval (alfred-evals #5). In the 2026-12-13 Railway case, one notice schedules a patch and a separate thread with a different subject reports the production database image upgrade. The composer got the upgrade notice in its mail list and left both message bodies unopened. The brief should correct the user action it carried forward. The upgrade notice supports the upgrade, and connection health needs its own evidence. |

The CC BY-NC sources are permitted only while Alfred is not commercial. Items from the owner's traces are redacted before they go to Langfuse (ADR-0133).

**Code guarantees.** Each one names its proof:

| Guarantee | Proof |
| --- | --- |
| Every run, including a skipped run and a quiet run, has an outcome and a reason | The outcome column is a non-null enum and the reason is required (a DB constraint) |
| One CI transition to `failure` starts one run, not one run per job | The occurrence key is the transition id (ADR-0027 uniqueness) |
| A digest does not deliver an item two times | The seen-set write in run memory, in the same transaction as the delivery |
| A background run cannot change a standing instruction | The instruction tools are not in the layers of a background run, so the call does not compile (section 6) |
| A step over the escalation cap runs on Haiku and the record says why | The escalation route reads the month's spend before it chooses the model |
| A background run calls a high-risk tool only when its revision approved that exact descriptor (decision 23) | Dispatch reads the approval on the revision and compares the descriptor hash before the call |

## 2. Owner decisions, 2026-12-02 to 2027-01-01

1. **Workflows and the harness come first.** They go before triage, the journal, and memory in the README order. This lifts core-agent.md's "not now".
2. **The read-only Context layer is on by default for every run**, including the workflows the owner writes. Fine-grained permission composition comes later. Alfred has one user, so scopes are not a concern now.
3. **A small day block goes into every turn**: today's briefing, open items, and the connected integrations. Everything else (Instructions, Notes, history) comes from a **gather step that the harness runs before the loop**, and the model can search for more during the run. Standing instructions are found, not all put into the prompt.
4. **Triggers:** a neutral state-change event with typed conditions, and time schedules ("every Sunday at 07:00"). The UI shows both the periodic and the event-driven kind. Dimension's trigger forms are the reference.
5. **Escalation routes the whole step** to a bigger model. It is not an advisor that the small model consults.
6. **The "only if" gate** before an event-triggered loop runs on **Haiku 5.5 at high effort**.
7. **Background output:** each workflow run gets a chat-like view that the owner can open. The rest of the delivery policy is planned later.
8. **GitHub writes use a bot identity:** Alfred's GitHub App, pushing to its own branch prefix. The owner merges.
9. **At onboarding, Alfred drafts one or two workflows** from the owner's data and saves them switched off.
10. **Effect** (`effect`, ADR-0129) is used for the new harness module: services, layers, tagged errors, and a scope for each run.

Owner review of this page, 2026-12-02:

11. **The escalation target is GPT-6.2 Sol at `high`**, with a cap of $25 each month. Sol costs half as much as Opus 5.5 and leads at `high` on the aggregate index and on tool workflows ([escalation research](../research/2026-12-02-escalation-model.md)). A prompt change covers the writing gap. A writing sub-agent is a later measurement, not a commitment (section 3.7).
12. **Gather has two passes**: a code recall pass that always runs, and a model selection pass that runs only in a background run. In chat, the model of the turn selects. A background run does not need to be fast (section 4). *Changed 2026-12-07 (owner, run-surface.md decisions 14 and 15):* the selection is a part of each `gather()` call of a background run, before the loop and inside it, and it uses the model of the run.
13. **A core goes into every run**: the reads, Code Mode, the scratchpad, run memory, artifacts, and the memory tools (section 3.1).
14. **Memory and instructions are two things.** Memory is implicit and comes from evidence. A background run writes it directly. Each write is a version with its provenance. The owner can ask for the provenance in chat and correct it there; a correction is a new version, not an erase. A background run does not change standing instructions. Permission to do so is deferred to permission composition (section 3.5).
15. **Typed conditions** are the fields that the fold already stores, with `from` and `to` on the state, equality and one-of checks, and one join: "on a pull request". Each integration declares its poll interval. Calendar polls every 15 minutes (section 5.2).
16. **A trigger must work across every integration**, also an MCP server whose lifecycle and purpose Alfred does not know. That trigger is "watch a read" (section 5.4).
17. **Budgets**: a cost cap and the existing step cap for each run, one wrap-up step at the cap, and a pause after three failed or capped runs in a row. The first values are $0.25 for each background run, and $0.75 when the run escalates. Review them after two weeks of run records (section 3.6).
18. **The eval gate** has five model-judgment cases, seeded from public sources where one fits, and a list of code guarantees with their proofs (section 1).

Owner decisions while the cases were written, 2026-12-02:

19. **Haiku checks each escalated report.** After an escalated step writes a report, a Haiku check step lists each required pack item that the report does not state. A missing item is a failed check (section 3.7).
20. **Each judgment is a function in `src` before the build.** The prompt and the output schema of each model judgment live in `@alfred/assistant/harness` with no wiring. The eval imports them, and the harness build wires the same functions, so the eval grades the real path from the first case. The cited-write case grades the chat memory extractor first, because it is the background memory writer that exists today. The thread worker and the nightly pass of memory.md §5 get their own arms when they exist.

Owner decision, 2026-12-03:

21. **The evals live in a private repo.** The cases come from the owner's production data, for example the redacted standing instructions of case 1, and the `alfred` repo is public. So every eval moves to the private repo `99Yash/alfred-evals`. It is cloned at `packages/assistant/evals/`, and `.gitignore` ignores that path, so the eval paths on this page stay valid in the clone. The judgments that the evals grade stay public in `@alfred/assistant/harness` (decision 20). Public CI does not check an eval now (ADR-0133, amendment 2026-12-03).

Owner decision, 2026-12-05:

22. **A built-in workflow gets the full power of the harness, and the API stays able to restrict it.** A built-in revision, for example the briefing, lists every capability that a background run can have (section 3.1). So the briefing can call `web_search` and `fetch_url`. The list stays on the revision, and dispatch checks it for every run kind. To restrict a built-in workflow later, change its revision, not the code that runs it. The rows of section 3.1 that say "No" for a background run do not change. A run with no user present cannot ask a question, and it must not write an Instruction for the user (ADR-0137 decision 4). Delegation waits for its cost measurement (section 7).

Owner decisions, 2026-12-05 (second review):

23. **The owner approves a workflow's high-risk tools when the workflow is made, for that workflow only.** A background run has nobody to approve a card, but it must reach every integration at run time. So the activation card (ADR-0136 decision 2) names each high-risk tool that the workflow uses, and the owner's approval goes on the revision. A tool is high risk when no existing authority confirms it for a background run: an MCP read with no code pin, no read-only resource, and no owner review; a `secret` read; an egress read; or an outward `system` capability. The approval does not move to chat or to another workflow, and a changed descriptor ends it. The detail is in section 3.2 and the ADR-0136 amendment of 2026-12-05.
24. **The last three briefings go into the day block, as Alfred's own output.** The owner says that the last three briefings are wrong now. So each one carries the author tier Alfred (section 4). A run uses them for continuity, to not repeat an item, and to correct an earlier wrong claim. A briefing is never evidence of a current state (principle 5, memory.md §3.3 rule 4). The eval case "No stale repeat" (section 1) checks this.

Owner decisions, 2026-12-07:

25. **Recall finds the Instructions for a run, and no run gets every Instruction.** The count of Instructions is small, but one Instruction can be long, so their tokens can be many. Decision 3 stays. Recall leans to high recall, because a missed Instruction is worst error 4 and an extra candidate costs only tokens in the selection. Section 4.1 has the design.
26. **Each Instruction has two texts: the user's words and Alfred's reading.** The reading is one sentence that the model writes at save, in the shape "what it is; when it applies". The index searches both texts, and a run sees both. The user's words win when the two disagree, and then the model reads the source thread. No separate title. Section 4.1 and [memory.md §5.3](./memory.md#53-instructions) have the detail ([research](../research/2026-12-07-memory-entry-shape-and-retrieval.md)).
27. **The order of work follows the dependencies, not the fastest path.** A step comes after each step whose data or shape it reads. One list in section 11 holds the order for the harness, the run surface, workflows, and memory.

Owner decisions, 2026-12-08:

28. **Every run has web search, and tools are composed, not removed.** `web_search` and `fetch_url` are in the core of each run kind: chat, a built-in workflow, and a workflow that the owner wrote (section 3.1). A revision can remove a tool that its job does not need. The default is the full set. Safety is in dispatch, not in a tool that is not there: the egress rules of ADR-0136 and the `fetch_url` cap for each run, with no repeat (#1885). This replaces the old rule of the briefing toolset, "a tool that does not exist cannot be misused" (`briefings/agent/tools.ts`), and it extends decision 22 from built-in workflows to every run.
29. **A failed read is a fact that the run gets. It does not stop the run.** The model can try another path with the tools that it has. Code still records the failure on the run, so the run is not silent (worst error 1). A result from another path cites its source. Example: on 2026-12-08 the GDACS read of the briefing failed, so the briefing could only say "may be missing". With decision 28, it can search the web for the warnings for the user's place. A web result is an official warning only when a named agency issued it. A news report is not an official warning.
    - **Use available sources together** (owner, 2026-12-13). The brief gives the model the question to answer. For example, establish who must act and what has happened since the first report. The model chooses which reads can answer that question within the run's budget. If one read fails or gives an incomplete answer to a question that matters, the model looks for related evidence in the record and in other connected sources. The evidence can arrive under a different title, in another thread, or through another integration. A notice can show who must act, a stored activity event can show what happened, and a live read can show the current state. Each claim cites the evidence that supports it. A failed read describes the check at the time it ran. Earlier briefings show what Alfred already told the user (decision 24). If the evidence runs out, the answer stays unknown. The authority rules of [ADR-0122 decision 3c](../decisions/ADR-0122-sources-state-facts-and-pointers-and-a-loop-carries-its-proof.md#3c-no-declaration-for-each-kind-a-thing-is-a-key-from-the-evidence-and-the-model-judges-with-cites) and [ADR-0141 decision 9](../decisions/ADR-0141-alfred-writes-its-own-source-handlers.md) apply to the fallback too.
30. **An open repair has no record of its own, and no sub-agent owns it.** A repair stays in the transcript of the surface where it happened: the tool call in chat, the input row of a briefing, or the outcome of a workflow run. The integrations page shows the state of each credential, by its address. When the owner asks in chat what needs attention, chat reads the briefings, the workflow history, and the chat turns on the user-scoped surface ([evidence-map.md §2](./evidence-map.md)). The rest of this decision:
    - **One repair shape.** The briefing, the alert email, and a workflow name a credential by its slug today. They move to the repair of ADR-0138: the address and the need. The recoveries that are not about a credential (`choose_account`, `grant_resource`, `enable_feature`, `retry`) do not change.
    - **A blocked run does not start again by itself.** The next scheduled run reads the source again, and the run view has a "Run now" button.
    - **An approval is not a repair.** An approval stays an ADR-0132 proposal. How often Alfred can ask the owner for anything is the open attention budget of [memory.md §12](./memory.md#12-not-settled).

Owner direction, 2026-12-25 (principles 4, 5 and 8).

31. **Alfred can offer an explanation and check it again.** When the answer in decision 29 stays unknown, Alfred can still give a useful possibility. It must say what supports the idea, what it inferred and what is missing. On request, it can explain the original conclusion, check it against the sources again and correct it. Section 3.6 gives the rule for every run.

Owner rule, 2026-12-26 (principles 4 and 8).

32. **Alfred queries a connected source again when its state now can change the answer.** The owner's words: "if any integration activity can be re queried or investigated at runtime then it should." A mail, a notification or a stored event starts the check. The source gives the state now. This covers each connected service, also an MCP server with no built-in reader. The rule is one text that rides the list of connected services (`packages/assistant/src/execution/connected-summary.ts`), so chat, a workflow, a sub-agent and the briefing get the same rule. It names no integration. Alfred makes no read when the answer would not change. After a failed read, he says what he last knew, from when, and that he could not confirm it now. The class of the source still decides what a read can store ([ADR-0141 decision 9](../decisions/ADR-0141-alfred-writes-its-own-source-handlers.md)). The eval case is `briefing-live-source`.

Owner decision, 2027-01-01 (principles 4 and 8).

33. **An access check is a read-only try, and it has four results.** A list of granted permissions does not prove what works. Example: on 2027-01-01 the Railway `get-bill` tool answered, although the granted scope looked too small for it. So Alfred tries the read, and the answer of the service is the fact, in the words of the service.

    | Who can fix it | What Alfred says |
    | --- | --- |
    | Alfred, alone | Nothing. He fixes it |
    | The user | What it costs the user, and the one step that fixes it |
    | Another person, for example the owner of a team account | What Alfred cannot see, and who must act. A new sign-in does not help, so he does not ask for one |
    | Nobody | One mention, and only when it matters to the user |

    - **A healthy connection can still refuse one read.** A role, a plan, or a box that the user did not tick can cause it. The refusal is a fact for the run (decision 29), and the model names who can fix it.
    - **A refusal that costs the user nothing today stays out.**
    - **Decision 30 does not change.** The check makes no record of a repair, and no sub-agent owns one. It is one of the reads of the run.

## 3. The harness

### 3.1 Context (read-only, on by default)

Every run gets three things, in this order:

1. **The day block**, put into the prompt: today's briefing, open items (todos and open asks), the connected integrations and their health, the day shape (how busy the day was, what shipped, and the CI results of each branch), the time, and the time zone. The day shape was the briefing tool `get_day_shape` (run-surface.md decision 10). It is small and has a fixed size. Dimension's chat prompt carried the same block and told the model to use it "as if you just know it". The last three briefings are in the day block, each marked as Alfred's output (decision 24). Older briefings come from recall when they apply.
2. **The gather pack.** It is made by a gather step that the harness always runs before the loop (section 4). It holds the Instructions that apply to this run, the relevant Notes, the relevant earlier episodes, and the run's own memory (section 3.5), each with its source.
3. **Search during the run.** The run can read and search, through Code Mode (ADR-0124), every store on the [evidence map](./evidence-map.md): mail, the activity record, object state, Notes, past chats, briefings, todos, and workflow history.

**The core** (owner review, 2026-12-02). The first four rows are in every run, also in a workflow that the owner wrote. The other rows are for chat, or need the revision to list them:

| Group | Tools | Chat | Background run |
| --- | --- | --- | --- |
| Reads and discovery | `current_time`, `search_tools`, `load_tool`, `load_result`, `read_user_context`, `read_chat_history`, `list_instructions`, `list_todos`, `corpus_search`, `search_context`, `code_run` | Yes | Yes |
| Run-local state | `read_scratch`, `write_scratch`, `promote`, and run memory (section 3.5) | Yes | Yes |
| The run's own output | `create_artifact`, `append_artifact_page`, `append_artifact_section`, `update_artifact` | Yes | Yes |
| Memory | `suggest_todo`, `resolve_todo`. No Note write: a run is not a writer of Notes, except the nightly pass (memory.md §5, ADR-0137) | Yes | Todos only. A run writes no Note (section 3.5) |
| Standing instructions | `remember` (it stores only standing instructions), `edit_instruction`, `forget_instruction` | Yes. `forget_instruction` already needs no card | No |
| Outbound web | `web_search`, `fetch_url` | Yes | Yes (decision 28). A revision can remove it |
| Delegation | `spawn_sub_agent` | Yes | Not until the measurement of section 7 |
| Questions and authoring | `ask_user`, `author_workflow`, `activate_workflow`, `recover_workflow` | Yes | No. A question becomes a proposal in the run's view (ADR-0099, ADR-0132) |

The table uses the tool names of today. [run-surface.md §3](./run-surface.md#3-the-shape) maps each tool to its path in the run surface.

Code Mode reads. A write is one typed call through dispatch, so each write has a tool-call row with its run and step.

Gaps today: chat sees standing instructions only by chance; a workflow that the owner wrote gets only its `allowedTools`; the briefing still has five local tools beside its shared reads (`briefings/agent/tools.ts`); memory (today the claim rows of `user_facts`) can be read but not searched; only the briefing can read the activity record and past briefings.

### 3.2 Reach (integrations)

Integration tools (built-in and MCP) that the revision lists, gated by connection health. Per the owner's 2026-11-14 decision ([workflow-use-2026-11-14.md](../research/workflow-use-2026-11-14.md)), a workflow may use every connection the owner has, under the approval rules that already exist.

**High-risk tools in a background run** (decision 23). Nobody is present to approve a card during a background run. So the approval comes before the first run, on the revision:

1. **The authoring step lists the tools that the brief needs.** Code, not the model, marks the high-risk ones from the tier rules (ADR-0096, ADR-0130, ADR-0136): no code pin, no read-only resource, and no owner review; a `secret` read; an egress read; an outward `system` capability.
2. **The activation card shows only the tools that need a choice.** One line for each: what the tool does, why this workflow uses it, and the risk as a fact from code, for example "Alfred cannot confirm that this tool only reads" or "the arguments go to api.example.com". The model writes the words, and code supplies the facts. The tools that need no choice get one summary line, for example "Also reads Gmail and Calendar". A card with no high-risk tool stays as it is now.
3. **The approval is on the revision, for each descriptor hash.** Only runs of that revision get it. Chat and other workflows do not. A changed descriptor ends the approval for that tool, as a drifted review does now.
4. **A high-risk tool that the revision does not approve is not called.** The run continues without it. The run view shows a proposal (ADR-0132) to add the tool, with its reason, so the run is not silent (worst error 1). An approval makes a new revision.
5. **A built-in workflow follows the same rule.** Its revision lists the confirmed capabilities (decision 22). The first time that the briefing needs an unconfirmed tool on a server that the owner added, for example a Railway read, it makes the same proposal.
6. **Writes do not change.** A write after third-party content is still a proposal (ADR-0136 decision 2). This approval covers reads and outward `system` capabilities only.

### 3.3 Effects

An outward effect follows ADR-0069 (risk tier), ADR-0136 (the revision lists the outward capabilities it uses; after third-party content, an outward call becomes a proposal), and ADR-0132 (a proposal carries its action, reason, and sources).

Effects come in stop points, in the style of Sentry Seer: **notify → draft → write to the owner's own stores → propose an outward effect.** A workflow can be given authority for its own-store writes in advance. An outward effect (send as the owner, buy, book, submit, merge, deploy) is always a proposal. Alfred never does these unattended.

### 3.4 Refusals

One closed catalog of typed refusals. The model sees each one with its fix, and the owner sees the matching prompt in the run's view:

| Refusal | Meaning | Fix |
| --- | --- | --- |
| `not_connected` | The integration is not connected | connect |
| `needs_reauth` | The connection needs a new sign-in | reconnect |
| `missing_scope` | The connection lacks a scope that this call needs | reconnect with the scope |
| `not_declared` | The revision does not list this capability | edit the workflow |
| `needs_approval` | The effect needs the owner | a proposal |

A read inside `system.code_run` returns its refusal as a value ([run-surface.md §4](./run-surface.md#4-the-rules)). The script can inspect `refused`, `fix`, and `message` and continue with other sources. A connection failure has the same catalog code and fix as a direct call, before and during execution ([ADR-0138](../decisions/ADR-0138-the-tool-seam-maps-a-typed-integration-failure-to-a-catalog-code.md)): the floor refusal of a direct call carries the code and fix in its result. The ledger keeps the offer even if the script omits the refusal, and the `code_run` result names each read that did not run with its path and fix (decision 29). A call that needs approval returns `needs_approval` with the fix `call_directly`. Only a direct call can show the approval card.

The floor still reports `needs_reauth` for a Google row that lacks a scope. When the repair names the missing scopes, Code Mode gives the script `scope_required` with the fix `reconnect`.

### 3.5 Run memory

A workflow remembers its earlier runs in two parts:

- **Earlier outputs.** The next run can read what the earlier runs produced.
- **A small structured store.** It holds a seen-set, a since-last cursor, or a last value. This is what lets a digest avoid repeats and lets a run answer "what did I send last week". Continuing one long conversation for each run does not give this.

The store is visible in the run's view, and the owner can clear it. It records what the run delivered or saw. It is not a judgment about the owner, so principle 5 ("the system must not learn from itself") does not apply to it. A run does not write a preference that it infers. The nightly pass can conclude it from the record ([memory.md §5](./memory.md#5-the-writers), ADR-0137).

**Memory and instructions** (owner review, 2026-12-02; amended by ADR-0137, 2026-12-03). They are two things, as in [memory.md](./memory.md) §3 and §5.3:

- **Memory (Notes)** is implicit and comes from evidence. Only the thread worker and the nightly pass conclude a statement from evidence, and the memory page writes the acts of the user ([memory.md §5](./memory.md#5-the-writers)). No other background run writes a Note. What the run read stays in the record, so the nightly pass can read it. A new value is a new version; Alfred never erases the old one. A concluded statement that the owner did not confirm is weak evidence with its mark visible (memory.md §3.4). When the owner asks in chat why Alfred holds a statement, Alfred shows its citations. The owner's correction in chat becomes a statement that the owner said, and it wins at once.
- **An Instruction** (a standing instruction) is a command. Only the owner's words make one. A background run does not add, edit, or retire an instruction. A workflow with permission to do so is part of permission composition (section 12).
- **Observability.** The run record lists every memory write: what changed, the version, and the evidence it cites. The run's view shows the writes. The Langfuse trace carries the same ids.

### 3.6 The run record and the budget

- **Every occurrence has a record:** why the run fired, was skipped, or stayed quiet; the gate's verdict; the gather pack; the refusals; the proposals. A quiet run is an outcome with a reason, not a missing row.
- **Budget for each run** (owner review, 2026-12-02): a cost cap in dollars, from the metering that every model call already has, and the step cap that exists (`turn-budgets.ts`). Cost is the cap that matters, and it also counts an escalated step. Steps already bound the tool calls, so there is no separate tool-call cap.
- **At a cap, the run takes one wrap-up step** with no tools. It writes what it has, what it did not finish, and why. The record says "stopped at the budget". A run that stops with no output is worst error 1.
- **A workflow pauses itself after three failed or capped runs in a row**, and tells the owner in the run's view (and in the briefing until delivery is designed).
- **The first values:** $0.25 for each background run on Haiku, and $0.75 when the run escalates. The step caps stay. Review the values after two weeks of run records. This settles the shape of core-agent.md section 9; the values stay a trial.
- **Dry run:** the owner can run a workflow on real data with all effects held. Lindy has this.

**What supports a conclusion** (decision 31). One direct source can answer a routine question if it covers the right item, account and time. A delivery notice can show what the carrier reported. It cannot tell Alfred who took the parcel. Two copies of the same notice give one account of the event. A time match can suggest a link between events. To say one caused the other, look for evidence of the link.

Keep the answer short. If the uncertainty affects what the user should do, check the strongest available source and look for contrary evidence. If no evidence favors one explanation, say what is unknown and what could settle it.

For each conclusion the user sees, keep the references with the result that used them ([memory §4.1](./memory.md#41-what-a-statement-cites)). Keep the source, the item or version, the time it describes when known, and when Alfred checked it. Include a failed or incomplete check if it affected the conclusion. The record must distinguish evidence available then from evidence found later.

| Request | What Alfred does |
| --- | --- |
| “Why did you say that?” | Find the original answer and its references. Show the relevant source words or values, their dates, the inference and any gap. If the original evidence is missing, say which part cannot be reconstructed. |
| “Check again.” | Read the cited items and look for evidence that could change the answer. For current state, check the source that owns it. For a past event, check the history for that time. Distinguish a change since the answer from an error in the answer. If a check fails, give the date of the last successful check and say what remains unknown. |
| “I collected it myself.” | Apply the user's correction to the claim it concerns ([memory §4.2](./memory.md#42-guarantees-on-a-change)). Correct the answer in this turn. A correction about who took the parcel leaves the carrier's original report intact. |

An earlier answer identifies the claim to check. It cannot support its own claim. A possible explanation alone gives no permission to act, change a provider state, close a loop or lower a security label.

### 3.7 Escalation

The harness escalates, never the small model. The whole step moves to a bigger model at these points:

- the run kind is open-ended research or synthesis;
- the step writes prose that the owner reads (a report, a draft);
- the step comes just before the first proposal or own-store write;
- a check failed, or the harness found a loop;
- the owner asked for it.

**The target** (owner review, 2026-12-02): **GPT-6.2 Sol (`gpt-6.2-sol`) at `high`**, on a new `escalation` route. The [escalation research](../research/2026-12-02-escalation-model.md) recommended Opus 5.5 for prose and factual care. The owner chose Sol: it costs half as much (about $11 against $23–40 for each 100 steps), and it leads at `high` on the aggregate index (55 against 52) and on tool workflows (69.9% against 63.2%).

- **Writing.** A prompt change covers the writing gap. A writing sub-agent (Haiku is a candidate) is a measurement of section 7, not a commitment.
- **Omission.** Sol omits key facts more often than Sol 6.1. The citation check of Gather does not catch an omission, so the completeness eval case (section 1) holds this risk.
- **The cap:** $25 each month. When the month's escalation spend reaches it, the step runs on Haiku 5.5 at `high`, and the run record says that the step did not escalate because of the cap.
- **Before the first escalation:** probe the Cloudflare gateway again (it returned 401 for this model on 2026-11-18). The AI SDK is already new enough: `@ai-sdk/openai` 4.0.126 knows `gpt-6.2-sol` (bumped 2026-12-02, with the rest of the AI SDK set).

## 4. Gather: one block, not four copies

Four designs already find what is relevant before they act:

- the reply-drafting gather (built, `packages/assistant/src/reply-drafting/gather.ts`);
- the triage gather (triage slice 6, designed);
- the nightly pass of memory ([memory.md §5.2](./memory.md#52-the-nightly-pass); it replaces the journal's pre-briefing pass);
- the name lookup of memory ([memory.md §6.2](./memory.md#62-the-name-lookup-at-the-start-of-a-turn); it replaces the closed draft resolution.md).

Principle 3 says these use one mechanism. **Gather** is a read-only step that the harness always runs before the loop, and that the loop can call again. Its input is the run's job (the brief, the trigger event, the day block). Its output is a pack in which each item cites its source. Code checks that each quoted span is present in its source, as the journal does. The model judges what is relevant (principle 4). Code guarantees that the step runs and that its citations are real.

Each of the four pages keeps its own job and its own worst error. They share the mechanism.

**Two passes** (owner review, 2026-12-02):

1. **Recall (code, always).** It runs before the loop in every run. It matches names (memory.md §6.2 step 1: normalized text and `pg_trgm`), makes the list of what exists, matches Instructions and Notes, and reads the run's memory. Each item carries its source and its **author tier**: the owner, a source, a third party, or Alfred. The pass has a fixed size.
2. **Selection (model, background runs only).** It is a part of each `gather()` call of a background run: the call before the loop, and each call inside it, for example the nightly pass for each candidate (run-surface.md decisions 14 and 15). The model of the run chooses what is relevant from the recall and quotes it. Code checks each quote against its source. A background run does not need to be fast, so it pays for this call. In chat, the model of the turn selects in its first step, so a chat turn does not wait for one more model call.

**How memory maps onto Gather** (the drafts resolution.md and consolidation.md closed on 2026-12-03, ADR-0137):

- **The name lookup** (memory.md §6.2). Its step 1 is the recall pass, not a second mechanism. It keeps its outcomes, its question rule, and its log.
- **The nightly pass** (memory.md §5.2). It is an ordinary workflow on this harness. For each candidate, it calls Gather again from inside the loop. The rule that Alfred's own output is never evidence (memory.md §3.3 rule 4) is a code rule on the author tier: an item that Alfred wrote cannot be the only citation for a new judgment.

### 4.1 Recall for Instructions

Owner decision 25, 2026-12-07. **Recall is wide, and selection is narrow.** The recall pass has no strict cutoff. The model selection (in chat, the model of the turn) removes the candidates that do not apply.

**Why code does not tag an Instruction with a workflow.** "Stop telling me about Ben Book" applies to the briefing, triage, and chat, and it names no workflow. A tag that the model writes at save also misses a workflow that the user makes later. Only a model that reads the Instruction and the job of the run can decide if the Instruction applies (principle 4).

**The matchers.** The query is the job of the run: the brief, the trigger event, and the day block. Each matcher catches a different miss:

| Matcher | What it catches | Example |
| --- | --- | --- |
| Vector similarity (the embedding model of ADR-0021, `pgvector`) | The same meaning in different words | "Keep it brief" for the briefing |
| Postgres full-text search (`tsvector`) | The same words | "briefing", "digest" |
| A name match between the Instruction and the things in the run (`pg_trgm`, as in [memory.md §6.2](./memory.md#62-the-name-lookup-at-the-start-of-a-turn) step 1) | A thing that the Instruction names | "Ben Book", when a Ben Book mail is in the run |

Code joins the lists with reciprocal rank fusion (RRF: one score from the rank of an item in each list). Then code fills the pack up to a token budget.

**The index.**

- **A long Instruction is indexed in parts.** Each part has its own embedding and its own full-text entry. Then a condition in the third paragraph can match when the first paragraph does not.
- **The index holds two texts for each Instruction** (decision 26): the user's words and Alfred's reading. The reading is a key next to the words, never in place of them. In LongMemEval, a model-written key added to the body raised recall by 9.4%, and a short key in place of the body lowered it ([research](../research/2026-12-07-memory-entry-shape-and-retrieval.md) §4).
- **The reading says when the Instruction applies.** "Never use emojis" shares no words with "write the morning briefing". Its reading, "a style rule; it applies to any prose that Alfred writes", gives the vector matcher a target. This also finds a general rule for a workflow that the user makes later.

**The pack.** Each candidate shows Alfred's reading, marked as Alfred's, and the user's words as a quote with the date. The pack holds the full words when the candidates fit the budget. When they do not fit, it holds the reading and a preview of the words, with the id, and the model reads the full text by id. A model that sees only a short text can skip an entry that applies, so the full text is the default. The selection step of a background run reads the full text of each candidate, because a background run does not need to be fast.

**The recall log.** The run record (section 3.6) keeps the ids that recall found and the ids that the model selected. When the user says "I told you not to", the log shows which step missed: recall or selection. The log is also data for the eval case "Applicable instruction" (section 1). That case must hold a general rule that shares no words with the job, because it is the hardest miss.

| Question | Owner |
| --- | --- |
| Whether an Instruction applies to this run | Model |
| The words of Alfred's reading, at save | Model |
| That the user's words win, and that the model reads the source thread when the reading and the words disagree | Model, with the thread link from code |
| That recall runs before the loop, with every matcher, up to the budget | Code |
| That the log records what recall found and what the model selected | Code |

## 5. Triggers

### 5.1 The kinds

| Kind | What fires it | State today |
| --- | --- | --- |
| Schedule | A time rule: presets and plain language that the authoring tool turns into cron (DST-safe, the owner's time zone). Later: relative to a calendar event ("30 minutes before a meeting with X") | Raw 5-field cron box |
| Event | A typed event from an integration, with conditions that code checks | Gmail typed; GitHub raw only; `filter` is never checked |
| State change | `object_state.transitioned`: `{provider, kind, objectKey, from, to}`, published when the object-state store updates a row | Not built. The store updates rows in place and publishes nothing |
| Watch a read | A change in the result of a read-only tool, built-in or MCP (section 5.4) | Not built |
| Manual | Run now | Built |

No product in the research has a typed "changed from A to B" trigger. They use a broad "updated" event with a filter, or a poll that keeps the last value. The state-change event is new ground, and it matches ADR-0118 (deferred state-change rows) and ADR-0122 decision 2.

A source with no push (Railway, Calendar, the MCP servers) uses a scheduled poll with a cursor, and the poll publishes the same events.

### 5.2 Conditions

Each integration declares, in its registry entry, the typed conditions that its events and object kinds support. Code checks them before a run starts. The authoring tool and the trigger form both read the same declaration. Each trigger reads as a sentence, for example "When CI fails on a pull request in owner/repo".

**The vocabulary** (owner review, 2026-12-02) is the fields that the fold already stores, and `from` and `to` on the state. A condition adds no new data:

| Kind | Fields | States |
| --- | --- | --- |
| `ci_target` (`owner/repo#branch`) | `repo`, `head_branch`, `head_sha` | `success`, `failure` |
| `pull_request` | `repo`, `number`, `head_ref`, `head_sha` | `open`, `merged`, `closed` |
| `deployment_target` (Railway, Vercel) | `project_id`, `service_id`, `environment_id` | its `status` |
| Gmail `message_received` | the sender, the labels, and the triage label from `email-triage.classified` | n/a |

- A condition is an equality or a one-of check. Example: "`ci_target` in `owner/alfred`, any branch, `success` → `failure`".
- **One join:** "on a pull request". `ci_target` has no PR number, so the join finds an open `pull_request` with the same `repo` and a `head_ref` equal to `head_branch`. The CI formatter case (section 8) needs it. Another join waits for a case that needs it.
- A condition that this vocabulary cannot state goes to the "only if" gate.
- **Polls.** Each integration declares its poll interval in its registry entry. Railway keeps its pull minter. Calendar polls every 15 minutes, which is enough for "30 minutes before a meeting". An MCP server is polled only for a watch (section 5.4).

A condition that only prose can express ("only mail from clients") goes to the **"only if" gate**: Haiku 5.5 at high effort reads the brief and the event and returns yes or no with a reason. The reason goes in the run record. Dimension had the same gate.

### 5.3 Races

- **A duplicate occurrence** is already blocked by the occurrence key (ADR-0027).
- **A burst becomes one run:** five CI jobs that fail at once on one commit start one run. The transition of `ci_target` is the unit, not each job.
- **One active run for each object.**
- **A check at the start:** the run reads the object state again before it acts. If a newer push already made CI green, the run ends as quiet, with that reason.

### 5.4 Watch a read

Owner decision, 2026-12-02: a trigger must work across every integration, also an MCP server whose lifecycle and purpose Alfred does not know. Such a server has no fold, no states, and no declared fields. The generic trigger is **watch a read**:

1. **Only a read-only tool can be watched**, built-in or MCP. An MCP tool is read-only when it publishes `readOnlyHint` and no review says otherwise (ADR-0096, `packages/assistant/src/tool-runtime/mcp/invocations.ts`). So a poll never has an effect. The trigger names the tool, its arguments, and an interval that the owner sets (15 minutes or more).
2. **Code keeps the last result** in the workflow's run memory as a cursor (section 3.5). The first poll records a baseline and does not fire. A later poll fires only when the result is different.
3. **The "only if" gate decides whether the change matters.** Haiku 5.5 at `high` reads the brief, the old result, and the new result, and returns yes or no with a reason. A trivial change (a timestamp) is a quiet run with that reason. Code does not diff the structure, because it does not know the shape. The gate runs only on a change, so its cost is small.
4. **A result too large to compare** ends the poll as `too_large_to_watch`. The trigger pauses and the owner is told. Code does not cut the result and compare a part.
5. **A watch is the way in.** When one watched kind is used frequently, it gets a fold and typed conditions (section 5.2).

## 6. Effect as the implementation

The mechanism is the builder's choice under principle 6. The owner chose Effect (ADR-0129). The mapping:

| Effect (4.1.4) | Role in the harness |
| --- | --- |
| `Context.Service` | One service for each capability: `DayContext`, `Gather`, `Notes`, `Instructions`, `Activity`, `RunMemory`, `Proposals`, and the reach services |
| `Layer` | A run's capabilities are the layers given to it. Code that needs `Proposals` does not compile in a run that was not given it. A background run is not given the instruction writes of `Instructions` (section 3.5). This is where the later permission composition goes |
| `Data.TaggedError` | The refusal catalog in section 3.4, handled exhaustively |
| `Scope` | One scope for each run. Stop and cancel interrupt the whole run and its children (the missing abort signal in `ToolExecuteContext`, #163) |

Two limits:

- **Zod stays** the schema at each boundary. The harness does not use Effect `Schema`.
- **Effect `Schedule` is for retries only.** A workflow schedule stays durable in the database (ADR-0027), never in memory.

Every public function of the module returns a `Promise` (ADR-0129). The lint fence changes in the same change, and its stale message ("needs an ADR") is fixed then.

The model's tool calls happen at run time. Layers decide which tools exist in a run. They do not check what the model chooses.

## 7. The model and the harness

- **Haiku 5.5 is the default** for chat and background runs. The harness carries the stable work: the day block, the gather, typed tools with examples, and checks before the run ends.
- **Escalation** is in section 3.7.
- **Compare changes on the same evidence.** Use the run record to see what the run found, what it tried after a failed read, and what reached the output. Replay with the same inputs and tool results to compare a model judgment before and after a change. Check the changed step and the final result. Code checks what was read and cited. The eval checks what the evidence supports.
- **Vary where evidence arrives.** An eval can give the same confirmation in a different thread, in the activity record, or through a connected read. It checks that the judgment holds across these changes and that the run keeps a real user action visible when the evidence still calls for it.
- **Measure before relying on two current choices:**
  - In the one study with per-model data, Haiku 4.5 lost accuracy on short dependent call chains run through Code Mode (88.5 → 73.1), while bigger models gained. Measure Haiku 5.5 on dependent read chains through Code Mode and through typed single calls.
  - No study found sub-agents that help a small model. Sub-agents run on GPT-6 Luna and are not measured. Measure them against no delegation before a workflow fans out.
  - A writing sub-agent (Haiku is a candidate) against a prompt change alone, for the prose of an escalated step (section 3.7). The completeness case of section 1 scores both.

## 8. Test cases

Each new primitive is checked against these workflows:

| Workflow | Trigger | Needs | When |
| --- | --- | --- | --- |
| **Railway cost watcher**: look at Railway compute for Alfred and suggest a fix when something is out of the ordinary or a config change can save money | Schedule | Context, Reach (Railway), run memory (last value), quiet runs | First |
| **Weekend job search**: find companies that fit the owner's preferences, check the fit against the owner's profile, check past mail for earlier applications and cover letters, draft in the owner's tone | Schedule (Sunday 07:00) | Gather (Notes, Instructions, earlier application episodes), run memory (seen-set of companies), web research, escalation for the synthesis, drafts as proposals; later the voice document | Second |
| **CI formatter fix**: when CI fails on a PR because of a formatter, push the formatting fix | State change (`ci_target` `success` → `failure`, on a pull request) with conditions | A CI log read, a runner that can check out and run the formatter (GitHub Actions `workflow_dispatch`, [product-direction.md](./product-direction.md)), a bot-identity push to a bot branch, a proposal or authority given in advance | After the dev write path |
| **Briefing deploy status**: say whether a deploy is building, failed, or live (ADR-0122, amendment 2026-12-04) | Briefing gather | Context (the finished CI suites from the gather, built before step 3, ADR-0122 change 2026-12-05; a Code Mode read of Railway), Reach (the Railway MCP) | The CI fact now; the Railway read with step 3 (the briefing moves onto the harness) |
| **Briefing titles too short** | n/a | Not a primitive. A copy fault of the composer: make it an eval case (principle 1) | Any time |

## 9. What the model owns, and what code owns

| Question | Owner |
| --- | --- |
| What is relevant for this run (inside the gather) | Model |
| Whether a prose condition holds (the "only if" gate) | Model |
| Whether to speak, and the words | Model |
| Whether a change in a watched read matters | Model (the "only if" gate) |
| What a background run writes to memory, and which evidence it cites | Model |
| That the gather runs before the loop, and that its citations are real | Code |
| That an item that Alfred wrote is never the only citation for a new judgment | Code (the author tier) |
| That a typed condition holds | Code |
| That a watch polls only a read-only tool, and that the first poll does not fire | Code |
| When to escalate, and the monthly cap | Code |
| That every occurrence has a record and a reason | Code |
| That a run uses only the layers it was given, within its budget, and ends with a wrap-up step at the cap | Code |
| That a background run does not change a standing instruction | Code (layers) |
| That an outward effect is a proposal unless the revision has authority for it | Code (ADR-0136) |
| That a burst is one run, and the state is read again at the start | Code |

## 10. Theory state and code state

| Part | Theory | Code | The gap today |
| --- | --- | --- | --- |
| Context layer on by default, the core, the day block | Settled (owner review 2026-12-02; the last three briefings, decision 24) | Not built | Three loops, each with its own context path; an authored workflow gets only its `allowedTools` |
| Gather: recall and selection | Settled (owner review 2026-12-02) | Partly (reply drafting only) | Four designs, one built |
| Explain and check a conclusion again | Settled direction (decision 31) | Partly | Chat can read recent briefings. References for each conclusion and its original evidence are still missing across runs. |
| Recall for Instructions (section 4.1) | Settled (decision 25, 2026-12-07) | Not built | The briefing reads every Instruction in words (`briefings/workflow-operations.ts`). A run reads only the user's words, so "do that for briefings too" loses its "that" (`instructionText` in `knowledge/instructions-in-words.ts`). The `directive` field already holds a reading, but not in the shape of decision 26. The `instructions` table has no embedding and no full-text column. Search today is vector only (`knowledge/chunks.ts`, `knowledge/chat-exchanges.ts`) |
| Refusals | Settled (ADR-0138, amendment 2026-12-07; decision 30) | Partly | Code Mode returns the refusal and its fix as a value (run-surface.md §4 rule 4). The floor never produces `missing_scope`. The briefing and the alert email group their rows by the repair target (ADR-0138): one credential row per account, one source-wide row beside it, and a `delivery` need whose check reads delivery health. Workflow recovery (`WorkflowRecoveryAction`) still names a credential by its slug. Chat can read recent briefings. Workflow history is still missing. A saved briefing retains repairs from composition. Before delivery, Alfred checks each credential need again. A completed repair loses its button. A failed check keeps the offer. History shows the connection facts at the time of the run. |
| Run memory | Settled | Not built | No run reads its earlier runs |
| No memory writes from a background run, no instruction writes | Settled (owner review 2026-12-02; amended by ADR-0137, 2026-12-03) | Not built | The thread worker and the nightly pass do not exist yet. The memory page writes the acts of the user ([memory.md §5](./memory.md#5-the-writers)) |
| Run record, budget, dry run | Settled shape (owner review 2026-12-02); the values are a trial | Partly | No record for a quiet or skipped run; step caps only; no cost cap |
| Escalation by the harness to GPT-6.2 Sol | Settled (owner review 2026-12-02) | Not built | One model for each route; no `escalation` route; the gateway is not probed for `gpt-6.2-sol` |
| Triggers: schedule presets, typed conditions, state change, watch a read, the gate | Settled (owner review 2026-12-02) | Partly | Raw cron box; `filter` never checked; no transition event; no watch; no gate |
| The eval gate | Settled (owner review 2026-12-02; decisions 19 to 21) | Partly: `packages/assistant/evals/harness-*.eval.ts` in the private clone (decision 21), and the judgments in `@alfred/assistant/harness` | Case 1 holds the owner's five distinct directives (all mail triage); the other cases are synthetic. The owner's production claims cite no Alfred output (0 of 208 on 2026-12-02), but briefings restate beyond the mail they cite, so cases for the cited write need a check against all sources of a briefing, not only its cited mail. The change gate waits for real poll results |
| Effects in stop points | Settled (ADR-0132, ADR-0136) | Not built | #1853 |
| Effect as the implementation | Owner decision 2026-12-02 (ADR-0129) | Partly | The briefing composes read layers in `execution/briefing-reads.ts`. The rest of the harness has no layers yet |

## 11. Order of work

**The order follows the dependencies, not the fastest path** (decision 27). A step comes after each step whose data or shape it reads. This list joins [run-surface.md](./run-surface.md), [workflows.md §9](./workflows.md#9-order-of-work), and [memory.md §13](./memory.md#13-order-of-work).

1. **The eval cases of section 1 are written** (2026-12-02, decision 20). Next: the owner's redacted traces for case 5, checked against all sources of each briefing. The change-gate case needs a week of real poll results, so it is finished when the first watch runs (step 10).
2. **Typed-failures PR 2** (ADR-0138, 2026-12-05; the repair contract settled 2026-12-07). On a direct call, a dead refresh token or a missing scope inside a native Google tool reaches the model as a catalog code, and the chat offers the repair on the same turn. The amendment adds: an offer that points at the credential by its address and states its need, a server check that confirms a repair, the offer from the ledger of a Code Mode run, a grant for each Contacts source, the removal of old stored offers, and a button that repairs its target directly and refuses another account. No theory is open. Step 3 returns a refusal as a value with its catalog code and fix (run-surface.md §4 rule 4).
3. **The run surface on Effect** (run-surface.md §3 and §4): the two roots, one dispatch, and one Effect layer for each capability. The `system.*` reads and the briefing tools move onto the `alfred` nouns, for example `record`, `instructions`, and `run`. Behavior does not change. Each later reader is a noun on this surface, not one more `system.*` tool. The briefing gets its Code Mode reads in this step (ADR-0122 decision 4), and it gets `web_search` and `fetch_url` (decision 28). Its input rows move to the repair shape of ADR-0138 (decision 30). The names of the nouns and their verbs are settled (run-surface.md decisions 10 to 13).
4. **The stores of the context graph and memory.** Things get `kind` and `owner` (run-surface.md §6). The `notes` table gets stable statement ids. It comes after the demo table and the `/notes` page go, and its first rows come from what the user said or confirmed. The `links` table comes with it (memory.md §6.2). The stores come before the readers, because the name lookup matches the names in Note headers, and each link cites a Note statement or a provider fact. *Built 2026-12-29:* `notes`, `links`, and the seed script. `kind` and `owner` need no new column. A row of `integration_objects` holds its `kind`, and its owner is `provider`. A thing with no owner holds its `kind` in the header of its Note.
5. **The readers**: `alfred.things` (`match`, `kinds`, `list`, `get`), `alfred.notes`, `alfred.links.of`, and the user Note in the cached prompt (memory.md §13 step 4). *Built 2026-12-29:* `alfred.notes` and the user Note. *Built 2027-01-02:* `alfred.things`, with no people from mail (run-surface.md §10). `system.read_user_context` goes one part at a time (run-surface.md decision 27).
6. **The workflow mechanics, run memory, and the run record.** The briefing revision declares its shared tools. Dispatch checks the list against live availability. Built-in runs get revision ids, and the runner puts the destination on the revision (workflows.md §9). The briefing and memory-extraction ticks are on the generic dispatch (built, 2026-12-22; [workflows.md §4](./workflows.md#4-the-lifecycle)). Each built-in revision lists the full set of capabilities that a background run can have (decisions 22 and 28). Workflow recovery moves to the repair shape of ADR-0138, and the run view gets a "Run now" button (decision 30). Run memory and the run record come with a budget and a dry run.
7. **Gather** (section 4), built one time with all of its sources. Its recall reads the name lookup, Notes, Instructions, the record, and run memory, so it comes after steps 4 to 6. It has the author tier, the citation check, the rerank, and the foreground and subtext of the pack (run-surface.md §7). The reply-drafting gather moves onto it. The selection and the focus input are settled (run-surface.md decisions 14 and 15).
8. **The memory writers** (memory.md §13 steps 5 and 6): the nightly pass. The thread worker is stopped (owner, 2027-01-01). The memory page moves to Notes before the thread worker (owner, 2026-12-30). The nightly pass is a workflow on this harness, and it calls Gather for each candidate.
9. **Typed MCP paths, catalog search, and accounts by address** (run-surface.md decisions 2, 3, and 5). They need only step 3. They come before step 10, because "watch a read" and a Code Mode write call an integration path.
10. **The trigger family**: the transition event from the object-state store, typed conditions, the evaluated `filter`, schedule presets, watch a read, and the "only if" gate. Then the per-run chat-like view.
11. **Proposals** (ADR-0132, #1853) and the ADR-0136 capability lists. **Then writes in Code Mode** (run-surface.md decision 4). A background write returns `proposed`, so proposals come first.
12. **The test cases**, in the order of section 8. Then the onboarding drafts (decision 9).
13. **Remarks, lookouts, and the P.S.** (memory.md §13 step 7). **Then the deletes** (memory.md §13 step 8). The deletes come last.
14. **Later:** the voice document from sent mail, the dev write path (bot identity, runner, branch-only push), case objects, and permission composition with layers.

The measurements of section 7 run alongside steps 3 to 7.

## 12. Not settled

The owner review of 2026-12-02 settled the escalation target and its cap, the condition vocabulary and the poll cadence, the shape of budgets, and how Gather maps onto resolution.md and consolidation.md. These items stay open:

- **The budget values.** $0.25 and $0.75 are a trial. Review them after two weeks of run records.
- **Delivery.** Each run has a chat-like view (decision 7). What reaches the briefing, a push, or email, and the quiet policy, are planned later. This is linked to the push kinds in core-agent.md section 4.
- **The voice document**: how it is made from sent mail, where it lives, and who can change it.
- **Case objects**: a multi-day item with a status, a next check, and a hand-off. Deferred until a test case needs it.
- **Permission composition with layers**: deferred while Alfred has one user (decision 2). It includes a workflow that has permission to change standing instructions (decision 14).
