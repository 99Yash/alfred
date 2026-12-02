# The harness: what every run sees, remembers, may change, and when it starts

Status: draft, awaiting owner review. The owner decisions dated 2026-12-02 (section 2) are settled; the rest of the page is the design that follows from them and from the research, and it settles when the owner reviews it.

Read first: [workflows.md](./workflows.md) (one class, three provenances), [core-agent.md](./core-agent.md) (one runner, the destination, the voice), [ADR-0132](../decisions/ADR-0132-a-follow-up-is-a-proposal-that-carries-its-action.md) (proposals), [ADR-0136](../decisions/ADR-0136-an-effect-past-the-turn-needs-the-owners-authority.md) (an effect past the turn needs the owner's authority), [ADR-0129](../decisions/ADR-0129-effect-is-an-allowed-dependency-and-the-migration-is-gradual.md) (Effect is allowed), and the research that this page uses: [2026-12-02-personal-agent-workflow-primitives.md](../research/2026-12-02-personal-agent-workflow-primitives.md) and [workflow-use-2026-11-14.md](../research/workflow-use-2026-11-14.md).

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
4. **A run judges without what the owner already said.** It does not find the standing instruction or the claim that applies.
5. **The small model is left to decide what the harness must guarantee**, for example whether to search or whether to escalate. This is core-agent.md worst error 5 (the core and the edge swap places).

**The eval gate** (ADR-0133, principle 1). Before the first slice is built, these four become eval cases:

- A standing instruction that applies to a workflow is in that run's gather pack.
- A digest that runs two times over the same source does not repeat an item.
- Every run, including a skipped run and a quiet run, has a recorded outcome and reason.
- One CI transition to `failed` starts one run, not one run per job.

## 2. Owner decisions, 2026-12-02

1. **Workflows and the harness come first.** They go before triage, the journal, and memory in the README order. This lifts core-agent.md's "not now".
2. **The read-only Context layer is on by default for every run**, including the workflows the owner writes. Fine-grained permission composition comes later. Alfred has one user, so scopes are not a concern now.
3. **A small day block goes into every turn**: today's briefing, open items, and the connected integrations. Everything else (standing instructions, claims, history) comes from a **gather step that the harness runs before the loop**, and the model can search for more during the run. Standing instructions are found, not all put into the prompt.
4. **Triggers:** a neutral state-change event with typed conditions, and time schedules ("every Sunday at 07:00"). The UI shows both the periodic and the event-driven kind. Dimension's trigger forms are the reference.
5. **Escalation routes the whole step** to a bigger model. It is not an advisor that the small model consults.
6. **The "only if" gate** before an event-triggered loop runs on **Haiku 5.5 at high effort**.
7. **Background output:** each workflow run gets a chat-like view that the owner can open. The rest of the delivery policy is planned later.
8. **GitHub writes use a bot identity:** Alfred's GitHub App, pushing to its own branch prefix. The owner merges.
9. **At onboarding, Alfred drafts one or two workflows** from the owner's data and saves them switched off.
10. **Effect** (`effect`, ADR-0129) is used for the new harness module: services, layers, tagged errors, and a scope for each run.

## 3. The harness

### 3.1 Context (read-only, on by default)

Every run gets three things, in this order:

1. **The day block**, put into the prompt: today's briefing, open items (todos and open asks), the connected integrations and their health, the time, and the time zone. It is small and has a fixed size. Dimension's chat prompt carried the same block and told the model to use it "as if you just know it".
2. **The gather pack.** It is made by a gather step that the harness always runs before the loop (section 4). It holds the standing instructions that apply to this run, the relevant claims, the relevant earlier episodes, and the run's own memory (section 3.5), each with its source.
3. **Search during the run.** The run can read and search, through Code Mode (ADR-0124), every store on the [evidence map](./evidence-map.md): mail, the activity record, object state, claims, past chats, briefings, todos, and workflow history.

Gaps today: chat sees standing instructions only by chance; a workflow that the owner wrote gets only its `allowedTools`; claims can be read but not searched; only the briefing can read the activity record and past briefings.

### 3.2 Reach (integrations)

Integration tools (built-in and MCP) that the revision lists, gated by connection health. Per the owner's 2026-11-14 decision ([workflow-use-2026-11-14.md](../research/workflow-use-2026-11-14.md)), a workflow may use every connection the owner has, under the approval rules that already exist.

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

Gap today: `missing_scope` is declared but nothing produces it. A Google scope error reaches the model as `tool_execution_failed`. Typed-failures PR 2 ([typed-failures-v1.md](../plans/typed-failures-v1.md)) closes this, with or without Effect.

### 3.5 Run memory

A workflow remembers its earlier runs in two parts:

- **Earlier outputs.** The next run can read what the earlier runs produced.
- **A small structured store.** It holds a seen-set, a since-last cursor, or a last value. This is what lets a digest avoid repeats and lets a run answer "what did I send last week". Continuing one long conversation for each run does not give this.

The store is visible in the run's view, and the owner can clear it. It records what the run delivered or saw. It is not a judgment about the owner, so principle 5 ("the system must not learn from itself") does not apply to it. A preference that a run infers goes to the claims store as an agent claim, which the owner confirms (ADR-0123).

### 3.6 The run record and the budget

- **Every occurrence has a record:** why the run fired, was skipped, or stayed quiet; the gate's verdict; the gather pack; the refusals; the proposals. A quiet run is an outcome with a reason, not a missing row.
- **Budget for each run:** a cap on tokens and tool calls. A workflow that fails again and again pauses itself and tells the owner. The cap values are core-agent.md section 9 (budgets), and they are still open.
- **Dry run:** the owner can run a workflow on real data with all effects held. Lindy has this.

### 3.7 Escalation

The harness escalates, never the small model. The whole step moves to a bigger model at these points:

- the run kind is open-ended research or synthesis;
- the step writes prose that the owner reads (a report, a draft);
- the step comes just before the first proposal or own-store write;
- a check failed, or the harness found a loop;
- the owner asked for it.

Open: the target model and the monthly spend (section 9).

## 4. Gather: one block, not four copies

Four designs already find what is relevant before they act:

- the reply-drafting gather (built, `packages/assistant/src/reply-drafting/gather.ts`);
- the triage gather (triage slice 6, designed);
- the journal's pre-briefing pass ([journal.md](./journal.md));
- [resolution.md](./resolution.md) (draft: find what the user means before Alfred acts).

Principle 3 says these use one mechanism. **Gather** is a read-only step that the harness always runs before the loop, and that the loop can call again. Its input is the run's job (the brief, the trigger event, the day block). Its output is a pack in which each item cites its source. Code checks that each quoted span is present in its source, as the journal does. The model judges what is relevant (principle 4). Code guarantees that the step runs and that its citations are real.

Each of the four pages keeps its own job and its own worst error. They share the mechanism. How resolution.md and consolidation.md (both drafts) map onto Gather is part of their review.

## 5. Triggers

### 5.1 The kinds

| Kind | What fires it | State today |
| --- | --- | --- |
| Schedule | A time rule: presets and plain language that the authoring tool turns into cron (DST-safe, the owner's time zone). Later: relative to a calendar event ("30 minutes before a meeting with X") | Raw 5-field cron box |
| Event | A typed event from an integration, with conditions that code checks | Gmail typed; GitHub raw only; `filter` is never checked |
| State change | `object_state.transitioned`: `{provider, kind, objectKey, from, to}`, published when the object-state store updates a row | Not built. The store updates rows in place and publishes nothing |
| Manual | Run now | Built |

No product in the research has a typed "changed from A to B" trigger. They use a broad "updated" event with a filter, or a poll that keeps the last value. The state-change event is new ground, and it matches ADR-0118 (deferred state-change rows) and ADR-0122 decision 2.

A source with no push (Railway, Calendar, the MCP servers) uses a scheduled poll with a cursor, and the poll publishes the same events.

### 5.2 Conditions

Each integration declares, in its registry entry, the typed conditions that its events and object kinds support: for example `repo`, `branch`, and `conclusion` for GitHub CI, or `project` and `environment` for a deployment. Code checks them before a run starts. The authoring tool and the trigger form both read the same declaration. Each trigger reads as a sentence, for example "When CI fails on a pull request in owner/repo".

A condition that only prose can express ("only mail from clients") goes to the **"only if" gate**: Haiku 5.5 at high effort reads the brief and the event and returns yes or no with a reason. The reason goes in the run record. Dimension had the same gate.

### 5.3 Races

- **A duplicate occurrence** is already blocked by the occurrence key (ADR-0027).
- **A burst becomes one run:** five CI jobs that fail at once on one commit start one run. The transition of `ci_target` is the unit, not each job.
- **One active run for each object.**
- **A check at the start:** the run reads the object state again before it acts. If a newer push already made CI green, the run ends as quiet, with that reason.

## 6. Effect as the implementation

The mechanism is the builder's choice under principle 6. The owner chose Effect (ADR-0129). The mapping:

| Effect (4.1.4) | Role in the harness |
| --- | --- |
| `Context.Service` | One service for each capability: `DayContext`, `Gather`, `Claims`, `Instructions`, `Activity`, `RunMemory`, `Proposals`, and the reach services |
| `Layer` | A run's capabilities are the layers given to it. Code that needs `Proposals` does not compile in a run that was not given it. This is where the later permission composition goes |
| `Data.TaggedError` | The refusal catalog in section 3.4, handled exhaustively |
| `Scope` | One scope for each run. Stop and cancel interrupt the whole run and its children (the missing abort signal in `ToolExecuteContext`, #163) |

Two limits:

- **Zod stays** the schema at each boundary ([schemas.md](../reference/schemas.md)). The harness does not use Effect `Schema`.
- **Effect `Schedule` is for retries only.** A workflow schedule stays durable in the database (ADR-0027), never in memory.

Every public function of the module returns a `Promise` (ADR-0129). The lint fence changes in the same change, and its stale message ("needs an ADR") is fixed then.

The model's tool calls happen at run time. Layers decide which tools exist in a run. They do not check what the model chooses.

## 7. The model and the harness

- **Haiku 5.5 is the default** for chat and background runs. The harness carries the stable work: the day block, the gather, typed tools with examples, and checks before the run ends.
- **Escalation** is in section 3.7.
- **Measure before relying on two current choices:**
  - In the one study with per-model data, Haiku 4.5 lost accuracy on short dependent call chains run through Code Mode (88.5 → 73.1), while bigger models gained. Measure Haiku 5.5 on dependent read chains through Code Mode and through typed single calls.
  - No study found sub-agents that help a small model. Sub-agents run on GPT-6 Luna and are not measured. Measure them against no delegation before a workflow fans out.

## 8. Test cases

Each new primitive is checked against these workflows:

| Workflow | Trigger | Needs | When |
| --- | --- | --- | --- |
| **Railway cost watcher**: look at Railway compute for Alfred and suggest a fix when something is out of the ordinary or a config change can save money | Schedule | Context, Reach (Railway), run memory (last value), quiet runs | First |
| **Weekend job search**: find companies that fit the owner's preferences, check the fit against the owner's profile, check past mail for earlier applications and cover letters, draft in the owner's tone | Schedule (Sunday 07:00) | Gather (claims, preferences, earlier application episodes), run memory (seen-set of companies), web research, escalation for the synthesis, drafts as proposals; later the voice document | Second |
| **CI formatter fix**: when CI fails on a PR because of a formatter, push the formatting fix | State change (`ci_target` → `failed`) with conditions | A CI log read, a runner that can check out and run the formatter (GitHub Actions `workflow_dispatch`, [product-direction.md](./product-direction.md)), a bot-identity push to a bot branch, a proposal or authority given in advance | After the dev write path |
| **Briefing titles too short** | n/a | Not a primitive. A copy fault of the composer: make it an eval case (principle 1) | Any time |

## 9. What the model owns, and what code owns

| Question | Owner |
| --- | --- |
| What is relevant for this run (inside the gather) | Model |
| Whether a prose condition holds (the "only if" gate) | Model |
| Whether to speak, and the words | Model |
| That the gather runs before the loop, and that its citations are real | Code |
| That a typed condition holds | Code |
| When to escalate | Code |
| That every occurrence has a record and a reason | Code |
| That a run uses only the layers it was given, within its budget | Code |
| That an outward effect is a proposal unless the revision has authority for it | Code (ADR-0136) |
| That a burst is one run, and the state is read again at the start | Code |

## 10. Theory state and code state

| Part | Theory | Code | The gap today |
| --- | --- | --- | --- |
| Context layer on by default, the day block, the gather | Owner decisions 2026-12-02; page draft | Not built | Three loops, each with its own context path |
| Gather as one block | Draft | Partly (reply drafting only) | Four designs, one built |
| Refusals | Draft | Partly | `missing_scope` never produced (typed-failures PR 2) |
| Run memory | Draft | Not built | No run reads its earlier runs |
| Run record, budget, dry run | Draft; budgets open (core-agent.md §9) | Partly | No record for a quiet or skipped run; step caps only |
| Escalation by the harness | Owner decision 2026-12-02 | Not built | One model for each route |
| Triggers: schedule presets, typed conditions, state change, the gate | Owner decisions 2026-12-02; page draft | Partly | Raw cron box; `filter` never checked; no transition event; no gate |
| Effects in stop points | Settled (ADR-0132, ADR-0136) | Not built | #1853 |
| Effect as the implementation | Owner decision 2026-12-02 (ADR-0129) | Not built | Effect only in the MCP manager and `infra/` |

## 11. Order of work

1. **The owner reviews this page.** The eval cases of section 1 are written.
2. **Typed-failures PR 2**: `missing_scope` reaches the model. No Effect needed.
3. **The harness module (Effect)**: the Context layer (the day block, Gather, search over claims and the activity record) for every run kind. Built-in runs get revision ids, and the briefing and memory-extraction ticks move onto the generic dispatch (workflows.md section 4).
4. **Run memory and the run record**, with a budget and a dry run.
5. **The trigger family**: the transition event from the object-state store, typed conditions, the evaluated `filter`, schedule presets, and the "only if" gate. Then the per-run chat-like view.
6. **Proposals** (ADR-0132, #1853) and the ADR-0136 capability lists.
7. **The test cases**, in the order of section 8. Then the onboarding drafts (decision 9).
8. **Later:** the voice document from sent mail, the dev write path (bot identity, runner, branch-only push), case objects, and permission composition with layers.

The measurements of section 7 run alongside steps 3 to 5.

## 12. Not settled

- **The escalation target and the spend.** Which model (Sonnet or Opus), and what monthly spend is acceptable.
- **Delivery.** Each run has a chat-like view (decision 7). What reaches the briefing, a push, or email, and the quiet policy, are planned later. This is linked to the push kinds in core-agent.md section 4.
- **The condition vocabulary** for each integration, and the poll cadence for sources with no push.
- **Budgets.** The values, and cost caps versus tool-call caps (core-agent.md §9).
- **How Gather maps onto resolution.md and consolidation.md.** Both are drafts.
- **The voice document**: how it is made from sent mail, where it lives, and who can change it.
- **Case objects**: a multi-day item with a status, a next check, and a hand-off. Deferred until a test case needs it.
- **Permission composition with layers**: deferred while Alfred has one user (decision 2).
