# Alfred theory: start here

This page is the entry to the theory pages. It states why Alfred exists, how a user moves through it, which design principles apply to each stage, and what to settle next. It does not repeat the stage pages. It links to them.

Read this page before you design a change, add a prompt rule, a floor, a table, or a parser, or open an ADR.

| Page                                         | What it holds                                                                 |
| -------------------------------------------- | ----------------------------------------------------------------------------- |
| [product-flow.md](./product-flow.md)         | The built flow, verified against code and production, one section per area.  |
| [triage.md](./triage.md)                     | The settled target for email triage (ADR-0121).                               |
| [context-graph.md](./context-graph.md)       | The settled model of things, links, and state.                               |
| [memory.md](./memory.md)                     | The settled theory of memory (ADR-0137, 2026-12-03): Notes with checked citations, Instructions, the two writers, the default context, the name lookup, and remarks. |
| [personalization.md](./personalization.md)   | Personalization and autonomy. The user directs each workflow, Alfred advises and the builder changes the implementation. |
| [resolution.md](./resolution.md)             | Closed on 2026-12-03; superseded by memory.md §6.2. History only. |
| [consolidation.md](./consolidation.md)       | Closed on 2026-12-03; superseded by memory.md. History only. |
| [journal.md](./journal.md)                   | Closed on 2026-12-03; a journal entry is now a matter Note (memory.md). History only. |
| [core-agent.md](./core-agent.md)             | The settled theory of the core agent: one runner, its destination, the push, and the voice. |
| [workflows.md](./workflows.md)               | The settled theory of the workflow class: defaults, implicit, and user-authored as metadata on one row. |
| [harness.md](./harness.md)                   | Settled by owner review, 2026-12-02 (open items in its §12): what every run sees by default, remembers across runs, may change, and when it starts. |
| [run-surface.md](./run-surface.md)           | Settled by the owner, 2026-12-07: one API for our code and the model. Two roots (`alfred`, `integrations`), typed MCP paths, writes in Code Mode under the existing authority, accounts by address, and the `alfred` nouns with shared verbs. A proposal is `.propose` on a write path. `gather(focus?)` holds the selection. |
| [untrusted-text.md](./untrusted-text.md)     | Settled by the owner, 2026-12-05: how outside text goes in a prompt (one escaped `<untrusted>` element), and the prompt sites that still need it. |
| [outbound-data.md](./outbound-data.md)       | Settled by the owner, 2026-12-06: what leaves Alfred, to which destination, and for how long. A search engine gets only the subject of a search. |
| [evidence-map.md](./evidence-map.md)         | The accepted theory of the evidence map: which stores exist, how far back each reaches, what each answers. |
| [stores.md](./stores.md)                     | Closed on 2026-12-03; superseded by memory.md §2 and §6.4 (Record, State, and the two times). History only. |
| [product-direction.md](./product-direction.md) | The owner's plan compared with Dimension and with the built code.          |
| [state-machines.md](../reference/state-machines.md) | Each status machine, its transitions, and its invariants.              |

Last verified against code: 2026-11-21 at `b23d0ed09`. A row that names a later date changed after that check. The stage facts come from `product-flow.md` and keep the commit that each section names.

---

## 1. The vision

The owner's words, 2026-11-10, in short:

- Alfred is the best personal agent experience that the owner can have.
- The owner controls the system. No assistant company that the owner does not trust holds the mail.
- Many teams build personal agents, and some do it well. Alfred must find the areas where it is behind and improve them.
- One product at a time, made good. Work on other projects waits.
- Alfred sees the activity of every source that the user connects, as a human assistant would. Gmail is the first source. It is not the frame of a feature (owner, 2026-12-09; principle 8).

**The privacy boundary, as built.** The data stays in the owner's own deployment (Postgres and the workers). The model providers and the AI gateway see the content of each model call. "No untrusted assistant company holds the mail" is true. "No third party sees any mail" is not true. [outbound-data.md](./outbound-data.md) states what each destination may get.

**What "good" looks like.** An example from another product (Muse, 2026-11-02). The user asked the agent to compare MacBooks. Later, two unrelated mails arrived: Apple said that an iCloud account signed in on a MacBook Air, and Wise said that a card was added to Apple Pay on that MacBook. The agent joined the two mails to the open decision from chat. It asked: "Was that you? If it was, I'll close the whole Air-versus-mini thread." Alfred cannot do this today. [memory.md](./memory.md) is the theory for it.

---

## 2. The principles

Each principle comes from an owner correction. The tag says when the correction came:

- **Early:** the owner said it in a conversation, before a fault.
- **Late:** a production fault showed the problem, often months after an early correction.

The usual pattern: the owner states the principle early, and the agent applies it to the current diff only. The same fault then comes back in production. Thus **one owner correction is a rule for the whole area, not for one diff.** The owner's principles are not perfect, but the vision comes first. If a principle and the vision disagree, raise it with the owner. Do not work around it.

1. **A fix that only adds a rule is a warning.** The warning applies to a new prompt line, floor, regex, or sender list. Name the principle that the fault breaks. Make the fault an eval case. A PR that changes a prompt of the briefing, triage, or chat adds a saved eval case, or its body has one line that says why not. A gate works the other way too: a stage's theory names its worst error and its eval gate before the first slice of it builds ([ADR-0133](../decisions/ADR-0133-evals-carry-the-product-direction-langfuse.md)). *(Early 2026-06-02 and 06-26; late 2026-11-06: the triage prompt grew to 38 rules, and 21 of the 41 commits to `classify.ts` after 09-01 are fixes; 2026-11-22: the eval-lane audit found the forward rule missing, so the owner added it; 2027-01-02: 6 of the 22 PRs that this principle covers followed it only partly, mostly prompt changes with no saved case.)*
   Touches: triage, chat tool selection, todos, briefing copy.
2. **Know when to stop and rethink.** Stop patching and write the theory (the job, and what counts as an error) before code, when one of these occurs:
   - An area gets its third patch.
   - A patch changes the behavior of nearby rules.
   - The same input gets different results with no new evidence.
   - Each fix opens more follow-up work than it closes.
   A count proves the first trigger: `pnpm check:pr-body` asks a fix PR for a `Rethink` section when two earlier fixes in 30 days changed the same main file most. The other triggers stay a judgement.
   *(Late: the chess.com streak mail got 4 labels. A campaign grew from 3 items to 53, which the owner called "spiralling".)*
   Touches: every area. It applies most to triage and to campaigns.
3. **Reuse before you make.** Before you design, read `decisions.md`, these theory pages, and `sessions search`. Before you write a parser, a field, or a table, find the existing one. *(Early, two times: on 2026-11-04 a new loop object duplicated the context graph. On 2026-11-10 two sessions designed ADR-0121 again, and triage parses recipients again when `knowledge/gmail-reducer.ts` already parses them.)*
   Touches: context graph, memory, triage input, integrations.
4. **Facts go in, the model judges, and code owns only guarantees.** Give the model the facts in the words of the source. Do not change them into code verdicts (booleans, sender lists, floors). Code decides only what must never be wrong: security, the user's own correction, and a named person. The judge is never one stateless call. Where the model judges (a label, a matter, a remark, an ask, a todo), it can gather evidence from the settled stores of every integration before it decides. Importance weighs the whole picture. The user's words about what matters count wherever they occur. *(Early and repeated: "no hardcoded bot slugs" on 05-26, 06-02, and 06-09. Late: a stock instruction became 13 sender addresses and lost its meaning. The judge gathers: owner, 2026-11-14.)*
   Touches: triage, Instructions, connection copy, briefing, remarks, todos, asks.

   **Alfred knows its own acts.** A notice about an act is an alarm only while nobody knows who did the act. When the owner did it in Alfred, or Alfred did it, Alfred has the record. Each judge gets that record as a fact, for every source. This covers each act that Alfred is responsible for, not only a connection. Triage reads the record and checks nothing else. The briefing also checks the other sources at run time, before it reports a risk. The record answers "who did this?" and nothing else: a failure, money that is owed, or a service that stops stays loud. (Owner, 2027-01-01: the owner reconnected Sentry in Alfred, and the access notice from Sentry became `urgent` and the headline of the briefing. [triage.md](./triage.md#known-acts).)
5. **The system must not learn from itself.** Only what the user did is evidence. *(Late: `incrementSenderPrior` counted the model's own label until #1771 removed it, and production had 0 user corrections in 1,512 triage rows.)*
   Touches: triage priors, memory, the user model.
6. **The product job comes before the mechanism.** The owner decides the job of a feature, the worst error, the label set, and what Alfred may do alone. The agent decides parsers, schemas, and code shape. Dimension is a research input, not a default, because Alfred has one user. *(Early: Ably and TurboPuffer were rejected. CI failures are `fyi` because of the owner's workflow. The 2026-11-04 sweep closed 97 issues that gave no product gain.)*
   Touches: every new feature and ADR.
7. **The fewest moving parts.** Use the fewest functions, interfaces, and lines that do the job. A design or a PR that adds a part names the smaller option that it rejected, and why. Do not overload the model: send what it needs, in a clear shape. *(Early, 2026-11-10: send a trimmed object of mail facts, not a second model call and not the full raw message. Late, 2027-01-02: in a check of 73 PRs, this principle was the hardest to judge, because it gave nothing to compare with.)*
   Touches: triage input, chat prompt, tool surface.
8. **A feature covers every source. Gmail is one instance.** Design each feature for each source that the user can connect: mail, an event or API source, a local file, chat, and an MCP server that Alfred has never seen. One incident in one source is a test case, not the scope. Code reads what a source declares about itself. It does not branch on the slug, and it keeps no list of integrations or their scopes. A research brief lists scenarios from at least three source classes before it states a conclusion. An ADR from ADR-0140 on has an `## Across sources` section, and `pnpm check:decision-index` fails without it. When a design stops before it answers its first question, it lists the open parts under "Not settled". *(Early and repeated: "work flawlessly across integrations" on 07-14, "not hand-patching this for every integration" on 10-20, "gather should be one function" on 11-07, "I have said countless times" on 11-15, "even when we dont know lifecycle or purpose of said MCP server" on 12-02. Late: ADR-0139 checked its ladder on 14 payment mails only, and ADR-0140 first left steps 0 and 2 shaped for mail, 2026-12-09.)*
   Touches: asks and loops, triage, briefing gather, memory, the activity record, the source declaration, research briefs, ADRs.

   **The connected source supplies its state.** Alfred follows changes in the source even when the owner never opens Alfred. The source reports the state. The actor needs its own evidence. (Owner, 2026-12-14. [ADR-0140 decision 6](../decisions/ADR-0140-one-change-chain-records-each-version.md#6-each-source-ingests-activity-a-mutable-body-stays-live).)

---

## 3. The user lifecycle

```mermaid
stateDiagram-v2
    [*] --> SignedIn: Google sign-in (Better Auth)
    SignedIn --> Connected: Google integration connect
    Connected --> Researched: cold-start research (web only, one time)
    Connected --> Steady: first 8 mails, then push and poll

    state "Steady state" as Steady {
        [*] --> Ingesting
        Ingesting --> Triaged: one label per thread
        Triaged --> Todos: loud mail (flag on)
        Ingesting --> ObjectState: provider facts (GitHub, Railway, Vercel, Sentry)
        ObjectState --> Briefing: verifyLoops at gather
        Triaged --> Briefing
        Chat --> Memory: system.remember (mail instructions only)
        Ingesting --> Memory: memory-extraction cron 03:00
        Memory --> Triaged: instructions (target: triage profile)
        Briefing --> LoopClosed: not built
        Chat --> LoopClosed: not built
    }

    Researched --> Steady
```

Each stage has two states. They change separately.

**Theory state** (is the design thought through?):

- **Settled.** The owner approved a theory page or an ADR for it.
- **Partly.** Some pieces are settled. Other pieces are open, and the page names them.
- **Open.** Nobody has thought it through yet.

**Code state** (is it built?): **Built**, **Partly**, or **Not built**. "Built" means the code does what the theory says. Old code that a settled theory replaces is **Not built**, because the target is not built.

A stage can be Settled and Not built, or Open and Built. Both are valid states. Name the state before you work on a stage:

- **Settled, not built:** build it, slice by slice, with its gate.
- **Partly:** settle the open pieces with the owner first. Build only the settled pieces.
- **Open:** do theory work first (grill the owner, then write a theory page or an ADR). Do not write code, and do not patch the old code to cover the gap.

| Stage                  | Theory                                                                 | Code                                     | Detail                                                                                                    | Principles | Open pieces or largest gap                                                                                                                      |
| ---------------------- | ---------------------------------------------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign-in and connect    | Settled (as built)                                                     | Built                                    | [product-flow §1](./product-flow.md#1-cold-start-research-about-the-user)                                 | 6          | Sign-in does not start research. Only the Google integration connect starts it.                                                                 |
| Cold-start research    | Partly                                                                 | Built, web only                          | [product-flow §1](./product-flow.md#1-cold-start-research-about-the-user)                                 | 3, 4       | Open: the mailbox and the calendar as inputs, and research when a new integration connects. The owner asked for a revamp (2026-11-24): cold start is the first source for the people around the user, and later evidence must reconcile with it ([memory.md §6.2](./memory.md#62-the-name-lookup-at-the-start-of-a-turn)). |
| Ingest                 | Partly                                                                 | Partly                                   | [product-flow §3](./product-flow.md#3-email-tagging-triage)                                               | 3, 7, 8    | Settled: provider read state is a fold over the Record. A gap gives `unknown` until the source confirms the item again. The briefing still reads the arrival snapshot. Open: storage layout, the recovery bound, and fixtures for the State fold. |
| Triage                 | Settled (ADR-0121, [triage.md](./triage.md))                           | Partly (slices 0 to 3 and 4a built)      | [triage-theory-v1.md](../plans/triage-theory-v1.md)                                                       | 1, 2, 4, 5 | Slice 4a sends the instructions in words. Slices 4b to 4d and 5 to 7 (the named-person instruction, the 30-day re-triage, the profile, Gmail correction, known acts, gather, todos) are open. Settled (owner, 2026-12-07): the recall of [harness.md §4.1](./harness.md#41-recall-for-instructions) gives each workflow (triage, briefing, todos, reply drafts, user-written workflows) the standing instructions that apply to it. The nine-label set and the theory prompt are on `main` (`contracts/src/triage.ts`, `classify.ts:200`). |
| Todos                  | Settled (ADR-0121 decision 12: a follow-up that never changes a label) | Not built (old producer, flag off)       | [product-flow §2](./product-flow.md#2-action-items-todos)                                                 | 1, 6       | Object state does not close a todo. Only Gmail mints one.                                                                                       |
| Object state and loops | Settled for provider objects ([context-graph.md](./context-graph.md)) | Partly                                   | [product-flow §4](./product-flow.md#4-briefings-and-object-state)                                         | 3, 4       | ADR-0122 decision 3c (no declaration for each kind) is not built. A matter from chat is a matter Note, not a loop (decision 3d; memory.md).    |
| Briefing               | Partly (what it says: settled, 2027-01-01)                             | Built                                    | [product-flow §4](./product-flow.md#4-briefings-and-object-state), [§4.1](./product-flow.md#41-what-a-briefing-says) | 4, 7, 8    | It reports loops. It cannot close one or ask the user to verify one. An idle project has no record, so the model judges it from the sources of the run. |
| Chat                   | Partly                                                                 | Built                                    | [product-flow §5](./product-flow.md#5-chat-the-boss-agent)                                                | 1, 4, 7    | Chat can read recent briefings and activity. Triage labels and messages outside a turn remain open.                                                        |
| Memory and recall | Settled (ADR-0137, [memory.md](./memory.md), 2026-12-03), except its §12 | Partly (past chats and their recall) | [memory.md §11](./memory.md#11-theory-state-and-code-state) | 1, 4, 5, 7 | Past chats are searchable, and chat-time recall reads them. Instructions have their own table (2026-12-05). The `notes` and `links` tables exist (2026-12-29). `alfred.notes` reads the Notes, the front of the user Note is in the prompt, and a write of the memory page keeps it current. No thread worker (stopped by the owner, 2027-01-01), no nightly pass (#535). `alfred.things` is the name lookup in chat (2027-01-02), with no people from mail, and no code runs it before the first model step. Today memory is the claim rows of `user_facts`. The nightly pass runs GPT-6.2 Sol at `high`. The memory page shows the Notes and has the pin (2027-01-01). Open: the code boundaries for Sol's omission risk. |
| Workflows and the harness | Settled (workflows.md; [harness.md](./harness.md) by owner review 2026-12-02) | Partly | [harness.md §10](./harness.md#10-theory-state-and-code-state) | 3, 4, 5, 7 | No shared harness: each loop gets context its own way, an authored workflow gets only its `allowedTools`, no run reads its earlier runs, the trigger `filter` is never checked, and no state-change event exists. |
| Loop closing and asks  | Partly (ADR-0122 decision 3c: the user's word closes; a remark asks) | Not built                                | none yet                                                                                                  | 2, 4, 6    | Asks ride the briefing and the next chat, at most 5 each day (ADR-0121). An ask for an action is a proposal that carries the action, its reason, and its sources (ADR-0132, settled 2026-11-22). The push is the existing mail function with new kinds ([core-agent.md](./core-agent.md)). Open: the push kinds.                   |

---

## 4. What to work on next: foundations first

A foundation is a piece that many later stages read. Build a settled foundation before the stages that depend on it. Think through an open foundation before anyone builds on top of it.

| Foundation                                   | Theory  | Who reads it                                                     |
| -------------------------------------------- | ------- | ---------------------------------------------------------------- |
| One reader of the stored mail (mail facts)   | Settled | Triage, loop joins, briefing, the user model                     |
| Only the user's actions are evidence         | Settled | Triage, memory, the triage profile                               |
| A loop for each thing with an owning source (ADR-0122) | Settled | Loop closing, asks, briefing, todos                  |
| Memory: Notes with checked citations, Instructions, two writers, the name lookup, remarks ([memory.md](./memory.md), ADR-0137) | Settled (2026-12-03) | Chat (resolve a name, recall), triage, briefing, remarks, the triage profile, the Muse example |
| Code Mode as the read path ([ADR-0124](../decisions/ADR-0124-code-mode-is-the-chat-read-path.md)) | Settled; built (default on) | Chat reads, the nightly pass of memory |
| One workflow class for defaults, implicit, and user-authored ([workflows.md](./workflows.md)) | Settled | The runner, history, the settings surface |
| The harness: default context, gather, run memory, refusals, triggers ([harness.md](./harness.md)) | Settled (owner review 2026-12-02) | Every run: chat, built-ins, implicit and authored workflows |

The order (owner, 2026-12-02: workflows and the harness come first):

1. **Workflows and the harness.** Build in the order of [harness.md §11](./harness.md#11-order-of-work). The owner reviewed the page on 2026-12-02; the eval cases of its §1 come first. Triage and memory then run on the harness, so their gathers are one mechanism, not four.
2. **Triage under ADR-0121, starting with its foundations.** The theory is settled, so build it. The first two slices are foundations: the mail-facts reader (slice 0b, from `documents.raw`, so the model can judge if a mail is real) and the stop on self-learning (slice 1). The plan is in [triage-theory-v1.md](../plans/triage-theory-v1.md).
3. **Memory, built from its settled theory.** [memory.md](./memory.md) (ADR-0137, settled 2026-12-03) settles Notes with checked citations, Instructions in their own table, the thread worker, the nightly pass, the default context, the name lookup, and remarks. The Muse example is a matter Note, not a loop. Build it in the order of memory.md section 13. Instructions come first, because the deletes and the readers depend on them. The deletes come last. Code Mode (ADR-0124) is built and gives the nightly pass its read path. The triage profile is settled in [triage.md](./triage.md#the-profile): a durable part and a now section of at most 10 lines.

   Still open: the code boundaries for the omission risk of the nightly pass, what the user sees of Notes, and a remark outside a turn. The [Polylane research](../research/polylane-blog-2026-11-11.md#5-agent-shape-and-autonomy) applies: the default verdict is silence.
4. **Cold start from the mailbox and the calendar.** The first day is the first impression. It depends on the mail-facts reader from item 2.

---

## How to keep this page current

- Update a stage row in place when its theory state or code state changes. Do not add a changelog.
- Add a principle only when an owner correction does not fit an existing one. Merge before you add.
- When a stage gets a full section, link to it from its row and keep the row short.
