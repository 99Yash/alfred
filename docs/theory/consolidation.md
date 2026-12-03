# Consolidation: evidence-bounded continuity for matters, places, and durable claims

**Closed on 2026-12-03. Superseded by [memory.md](./memory.md) and [ADR-0137](../decisions/ADR-0137-memory-is-notes-with-checked-citations-and-instructions-are-separate.md).** The nightly pass of memory.md §5.2 is the one reconcile workflow. memory.md holds each owner direction of this page that still applies, with its date, and its §12 lists the open items. The text below is history. Do not build from it.

**Status: Draft, awaiting owner review (2026-11-30).** This page extends [journal.md](./journal.md) and [memory.md](./memory.md). It does not replace their settled rules. Nothing on this page is build authorization until the owner approves it. Section 2 lists the owner decisions that this draft already records.

Read first: [journal.md](./journal.md) §3–§6, [memory.md](./memory.md) §3–§6 and §9, [evidence-map.md](./evidence-map.md), and the principles in [README.md](./README.md#2-the-principles). The research and source citations are in [consolidation and proactive assistance](../research/2026-11-29-proactive-personal-assistant-consolidation.md).

---

## 1. The job

**Alfred keeps an evidence-linked view of the matters and unanswered questions that have a real consumer. It joins new evidence to them, revises their working hypotheses, and then chooses silence, a bounded remark, or a proposal.** A consumer is a live user request, an asked lookout, a confirmed claim that needs reconciliation, a workflow's missing context, or the event that opened or renewed a matter. The status "open" alone is not a consumer (section 4.5).

The goal is useful continuity, not a complete dossier. A direct chat question still uses the normal demand-time gather. Offline consolidation is for work that can wait.

The opening production example is abstracted here: two rides to a hospital and a pharmacy order arrived on the same day. Triage correctly labeled each item `receipt` for attention. No later reader joined their content. The example shows a missing correlation pass, not a triage-label fault and not proof of a diagnosis.

**Worst errors, in order:**

1. A hypothesis becomes authoritative: Alfred treats it as a claim, uses it as evidence for itself, states it as fact, lets it drive an action, or lets it lower a security label. A stored hypothesis with its label and alternatives is not this error.
2. Alfred states a candidate link as fact, especially a health, identity, or security claim.
3. Alfred stops watching a matter that the user asked it to watch, and the user does not know.
4. Alfred treats an episode as a durable change, or treats incomplete evidence as proof of closure.
5. Alfred spends attention, money, or private data without a useful result.

## 2. Owner direction and the boundary of this draft

Owner direction from 2026-11-29 and 2026-11-30:

- **Routine evidence work needs no permission prompt.** Alfred may gather, join, and research without asking for permission each time. The operational boundary is ordinary reads and reversible internal records. ADR-0130's secret, unclassified, and high-risk read gates remain unless the owner explicitly amends them. A background pass records and skips a blocked read. Outbound research still crosses a code-owned egress boundary (section 3).
- **Hold the leading interpretation and material alternatives.** A matter may prefer the most probable reading without blocking on a question. An unconfirmed reading can guide further safe research. It cannot support a factual assertion in a draft, close a loop, or lower a security label.
- **Horizons are model judgments.** Evidence and general knowledge can shape an expected course. General knowledge is a heuristic, never proof of a condition, return, resolution, or closure.
- **Conversational follow-up is wanted.** A relevant question inside chat can be content. Briefing and next-chat remarks still default to silence. Push remains limited to asks, results, and confirmations under [core-agent.md §4](./core-agent.md#4-the-push); this page creates no journal-remark push surface.
- **History stays queryable.** A new value supersedes; it does not erase the old value. Explicit rejection and correction remain user controls, not exceptions silently swallowed by this rule. The meaning of forgetting is open (section 11).
- **Recurring evidence should be noticed.** Repeated flights, stays, or other episodes can reveal a pattern. Recurrence is not preference, intention, or relocation.
- **Use the connected evidence first.** Multiple inboxes can arrive later. Their absence is a coverage fact, not a reason to invent a missing observation or to block this design.
- **Offline cadence only** for gap work (2026-11-29). The research compares on-demand and faster schedules only as counterfactuals, not as current direction.
- **Valid time decides conflict; received time orders work** (2026-11-30). This refines the 2026-11-29 rule "evidence dated before a user-asserted claim is history" (section 6).
- **An asked transaction proves the loop first** (2026-11-30). The A56 trail becomes an offline security-negative fixture (section 11).
- **Re-proposal after rejection or lapse needs material new evidence or a new user request** (2026-11-30). A model-judged need does not count. Section 7 owns this rule.
- **Memory reconciles across all integrations** (2026-11-30). Any new evidence can change what Alfred holds: a mail, a chat turn, a provider event, or a new integration connect. One generic workflow does this work, not a separate path for each source (section 3.1).
- **Queue live, judge in batches** (2026-11-30). Producers add candidates as events happen. The reconcile workflow judges them on the offline cadence. This keeps the 2026-11-29 offline-only direction.
- **Inference classes are an open list with a wildcard** (2026-11-30). Classes label candidates; they never block one. A kind outside the list is kept as `other`, with a kind name that the model writes (section 3.2).
- **Proposed claims grow support over time; deep work happens only when needed; idle ones retire after 90 days** (2026-11-30, section 7.1).
- **Verification asks use the existing ask surfaces** (2026-11-30): the briefing and the next chat, inside the shared attention budget, through the ADR-0132 proposal. No new surface.

This draft adds the alignment that the earlier design missed: one reconcile queue, consumer-led gaps, temporal place episodes, review-before-memory, code-backed coverage, and a named attention budget.

**Earlier directions on this branch.** The realignment changed some directions that earlier commits recorded. This table makes each change explicit:

| Direction | Source | Status in this draft |
| --- | --- | --- |
| Gap work runs on the offline cadence only | 2026-11-29 (`3e413ba5`) | Kept |
| The gap list is model-judged, with no code-owned slot list | 2026-11-29 (`3e413ba5`) | Kept, under the consumer rule (section 4.5) |
| A contradiction never supersedes a confirmed claim silently | 2026-11-29 (`3e413ba5`) | Kept, with the valid-time refinement (section 6) |
| Six inference classes: places, people, work, possessions, weekly shape, future dates | 2026-11-29 (`d120229b`) | Kept as an open list with a wildcard; classes label and never block (owner, 2026-11-30; section 3.2) |
| A new store reopens the blind searches through a connect event | 2026-11-29 (`d120229b`) | Kept as a rule: new reach reopens an exhausted or blocked gap (section 4.5) |
| Proposals use `proposeFact` with the fact-policy floor | 2026-11-29 (`d120229b`) | `proposeFact` stays the write path for claims that the existing authority already allows. A claim that needs verification goes to the user as an ADR-0132 proposal (owner, 2026-11-30; sections 3.1 and 7) |
| One run's proposals carry the check job's change cap | 2026-11-29 (`d120229b`) | Replaced: verification asks share the one attention budget (owner, 2026-11-30; section 8) |

## 3. Existing primitives and cadence

No new schedule follows from this page. Reuse of existing records is the default home. A new store is a later decision, made only after the identity and lifecycle contracts in section 4 are settled; reuse of the wrong aggregate is not "fewest moving parts".

| Stage | Existing home | Scope |
| --- | --- | --- |
| **Capture** | Mail and chat capture | Read new items and write the claims, links, and entries that their own evidence supports. Today the memory-extraction run (03:00 daily) reads at most 20 documents. It selects them newest first, from documents authored in the last 7 days that it has not read in that window. When more than 20 eligible documents arrive in a day, the older ones age out of the window unread. The window uses the authored time, so a late import with an old authored time is never read. This is a coverage defect. It is not the only reason an address claim is blocked (section 7). |
| **Correlate** | The journal pre-briefing pass, twice daily | Join new items to open matters and lookouts. The pass reads all new items itself ([journal.md §5](./journal.md#5-read-two-nets-that-catch-a-link)); it does not depend on the extraction pick. The first scope is journal-only: no network and no durable claim write. |
| **Consolidate** | The daily memory check job | Re-read accumulated evidence for existing claims and, if approved, open matters. Its read-only, no-network, never-creates-a-claim rules do not expand by implication. |
| **Act** | Briefing, next chat, and approvals | Carry a bounded remark or proposal. A run may also end in silence. Future push carries only asks, results, and confirmations under core-agent.md §4. |

The check job's `max(3, 15%)` cap applies to `correct`, `merge`, and `retire` verdicts on existing claims. It is not automatically a cap for new matters, gaps, research, or proposals.

**Live research is a separate host surface.** It needs a declared privacy rule, budget, and a code-owned egress boundary before it builds:

- A background pass asks for research with a structured request, such as a public entity and a fact kind. Code builds the query and chooses from the allowed destinations.
- The outbound request never carries episode text, user identifiers, inferred conditions, or text that a source supplied.
- Fetched content is untrusted evidence about what its source says. It grants no authority and carries no instruction that Alfred follows.
- Free-text background research is outside this boundary. It needs an explicitly accepted residual risk from the owner.

The model's judgment that a query is safe is not a security boundary. The first slice has no network, so this path is closed for it.

### 3.1 One reconcile queue for every source

Memory is reconciled across integrations, not inside one document or one source. The work has two halves:

- **Enqueue, as events happen.** Email tagging (on the triage classified seam), chat capture, provider events, a new integration connect, and the pre-briefing pass add **memory candidates** to one queue. A candidate holds its source occurrence, its raw evidence links, its class, and its producer. Enqueue does no judgment and no model call beyond the producer's own.
- **Judge, in batches on the offline cadence.** One reconcile workflow reads the queue in the pre-briefing pass and the nightly run. For each candidate, it gathers evidence across all integrations, then chooses one outcome:

| Outcome | When |
| --- | --- |
| **Write** | The existing authority already allows the claim, for example a user-authored statement under the fact policy |
| **Keep as hypothesis** | The evidence supports a candidate, but no write authority exists and nothing needs the user now |
| **Ask** | A consumer needs the claim and only the user can confirm it. The ask is an ADR-0132 proposal on the briefing or the next chat, inside the attention budget (section 8) |
| **Drop** | The evidence does not support it. The reason is recorded |

Each outcome removes the candidate from the runnable queue (section 4.5). One source occurrence gives at most one candidate of each kind (section 4.3).

The queue is also the coverage contract. A candidate that is not judged stays in the queue, and its age is visible. Nothing ages out unread, as documents do today in the 20-document extraction pick. Backlog size, age, and cost for each judged candidate are measured. The storage of the queue is open; it waits for the identity contract in section 4.3.

### 3.2 An open class list with a wildcard

The classes are **places, people, work, possessions, weekly shape, and future dates**, plus **`other`**. An `other` candidate carries a kind name that the model writes, such as `other: subscriptions`.

- A class labels a candidate for counting, routing, and eval. It never blocks one. Today a document-derived claim with an unknown key is dropped without a trace (`proposeFact` in `packages/assistant/src/knowledge/facts.ts`). Under this theory, it becomes an `other` candidate instead.
- An `other` claim is always agent-concluded and needs the user's confirmation before it is written as confirmed.
- Code counts `other` candidates by kind name. After a few months of use, the owner reviews the counts and promotes frequent kinds into named classes.
- memory.md states no closed key list. The closed list is in code (`classifyDocumentFactKey` in `packages/assistant/src/knowledge/fact-policy.ts`). This is therefore a code change under this theory, not an amendment of memory.md.

Alfred's own labels, briefings, journal notes, hypotheses, and earlier gaps are never independent evidence. They can guide a read. A new judgment must cite the raw record.

## 4. Four concepts, four contracts

The earlier draft used one word, "matter", for four things with different owners and guarantees. This draft separates them. The separation is conceptual. It does not require four tables.

| Concept | What it is | Who decides it ends |
| --- | --- | --- |
| **Matter** | A journal entry: prose, source links, and a stable identity | The user's word, or positive evidence of the outcome |
| **Hypothesis** | A versioned, non-authoritative interpretation of a matter, with material alternatives | It is replaced by a later version; it never "ends" into a claim |
| **Asked watch** | The promise that Alfred made when the user asked it to watch a matter | Only the user, or a delivered renewal question (section 4.4) |
| **Gap and attempt** | A gap is a durable question for a consumer. An attempt is one search for it over a named reach | Code, from the attempt outcome (section 4.5) |

A durable claim is **not** the next stage of a matter or a hypothesis. A claim needs a consumer, a supported statement type, raw evidence, and the correct authority. The journal entry itself is never that evidence.

### 4.1 Matter dimensions are separate

A matter has several dimensions. Each one changes on its own. A flat state list cannot hold, for example, a recurring matter whose latest episode is resolved, or a user-confirmed claim that new evidence conflicts with.

| Dimension | Values | Owner |
| --- | --- | --- |
| **Shape** | One-off, persistent, or recurring | Model |
| **Attention** | Active, or dormant for attention (the expected window or a noticed lookout's life has ended) | Code, from the expected window and lookout life |
| **World outcome** | Unknown, or resolved by positive evidence or the user's word | Model proposes from cited evidence; the user's word decides |
| **Support** | Candidate, corroborated candidate, or unknown | Model, from independent sources |
| **Confirmation** | Unconfirmed, or user-confirmed for an exact statement and version | User |
| **Reconciliation** | Consistent, or conflicted with cited evidence on each side | Code detects overlap of valid times; the model judges the meaning |

Dormant for attention is not closure. The entry remains for recall, and Alfred makes no factual closure claim.

### 4.2 Health and other sensitive episodes

Health-related logistics can form a journal matter. Proximity is one feature among source identity, recipient, account, repetition, later corroboration, and alternatives. It does not establish the patient, diagnosis, dosage, adherence, doctor's advice, or chronicity. Public research can establish a medicine's general documented purpose when the research surface exists. It cannot personalize that purpose to the user.

Incidental sensitive correlations stay out of briefings initially. A user-requested appointment summary or a relevant chat follow-up can use them with the journal's uncertainty wording. Durable health claims follow review-before-memory (section 7) or remain unwritten.

This rule needs a represented input before it can hold. Each remark records whether it is asked or noticed (code, from the matter) and a sensitivity category such as health, identity, location, or security (model). Code owns the surface rule: a noticed remark with a sensitive category is not eligible for the briefing. A wrong sensitivity category is the residual risk, and the replay measures it.

### 4.3 Identity, idempotency, and decision fences

Repetition, concurrency, and late work must not duplicate a matter or bring back one that the user closed. The storage is open. The contract is not:

- **Stable identity.** Each matter, hypothesis version, gap, remark, and proposal has a stable internal ID. A merge keeps the merged ID as an alias, so a later link to it still resolves.
- **One source occurrence, one record.** A source occurrence (a chat turn or an item) opens at most one matter. The in-turn chat tool, post-response capture, and a retried run that read the same turn find the same matter; they do not each write one. ADR-0132's "same tool and same input" rule covers one action, not this cross-run case.
- **Decisions apply to the version the user saw.** A confirm, correct, reject, stop, or forget carries the version that the user decided on. It applies only when that version is still current. Otherwise Alfred shows the new version again.
- **Decisions fence later work.** A decision records the source lineage that it covers. Work that started before the decision and derives from that lineage cannot commit after it. A rejected or stopped matter does not come back from the same lineage. Only material new evidence or a new user request can open a new one.

### 4.4 An asked watch never ends in silence

[journal.md §3](./journal.md#3-the-parts) already settles that Alfred asks before an asked lookout ends. A shared attention budget must not break that promise. The asked watch has its own lifecycle:

`watching → renewal due → question delivered → renewed, or ended with notice`

- No transition goes from `watching` or `renewal due` directly to an end.
- Code schedules the renewal question from the lookout life. The model does not rank it against other remarks.
- The question counts against the day's attention budget, and it goes before every noticed item. When the budget is full, the question waits, and the lookout's life extends until the question is delivered.
- The question states the end date. An unanswered question ends the watch only after that date, and the end is recorded. The wait length is a back-test value.
- The renewal question is not an ADR-0132 proposal. ADR-0132 lapse sends no further message, which would break this promise.

### 4.5 Gaps and attempts always stop

A **gap** is a failed or anticipated consumer need, not an empty profile field. It is operational work metadata, never a fact about the user and never evidence by itself. An **attempt** is one search for a gap over a named reach. One gap can have many attempts.

A gap needs an originating consumer: a user request, an asked watch, a confirmed claim that needs reconciliation, a workflow's missing context, or the event that opened or renewed a matter. The status "open" alone does not fund new work. Without this rule, a matter can create a gap, the gap can block, and the same matter can fund the gap again on each run without end.

Each attempt ends in one of three outcomes, and **each outcome leaves no runnable work**:

1. **Answered.** A supported answer or proposal exists. The gap is done.
2. **Exhausted on this evidenced reach.** Alfred searched a named, completed reach and found nothing. This is not a claim that no answer exists. The gap is parked.
3. **Blocked.** A source is missing, stale, capped, truncated, or unreadable. Nothing closes about the world. The gap is parked, not retried.

A parked gap gets a new attempt only when a trigger names what changed: material new evidence, a new reach (for example, a new store connects or a blocked source becomes readable), or a new consumer event. The durable home for the gap, its attempts, and its parked state can reuse run or resolution records. That choice waits for the identity contract in section 4.3.

## 5. Places and recurring episodes

Location is not one moving `current address` field. Alfred keeps these meanings separate:

| Evidence or hypothesis | Permitted meaning |
| --- | --- |
| Home or base | A durable claim only with user confirmation, validity, and history |
| A user-controlled biography | Dated self-description and corroboration, not proof of a current street address |
| Work, study, gym, a partner's home, or another regular place | A separate place hypothesis; frequency alone does not make it home |
| Flight or hotel booking | A reservation and expected travel episode, not proof of travel, stay, or return |
| Ride pickup or destination | One endpoint at one time, not residence or current location. A ride booked on the user's account can carry someone else |
| Contact, recipient, gift, or shared-household address | An address with unresolved subject attribution |
| Provider saved-place label | Source evidence that the label existed when read, not proof of current residence |
| One-time GPS fix | Device coordinates at one instant, not home and not durable memory |
| Old home or stay | Historical context, not a contradiction to a newer claim |

**Episodes come before claims.** A travel matter can hold bookings, rides, meals, and sign-ins during its expected window. Those items do not contradict a confirmed home city. A booking-free cluster of rides elsewhere has several explanations and cannot start a relocation. Even a booking proves the reservation, not the person's presence.

**Account activity is not the user's presence or act.** The user can book a ride on their own account for another person, for example a parent in the home city while the user travels. Another person can use the user's account. An item proves what the account did, not who was there. Account attribution needs separate evidence or the user's word.

**Recurring travel is a read-time pattern candidate.** Alfred can compare distinct episodes by destination, dates, and source coverage. Several receipts from one trip are not independent trips. A pattern such as "this city recurs as a destination" can improve travel preparation and later correlation. It does not establish preference, a second home, or the next trip. The pattern-cache decision in [evidence-map.md §9](./evidence-map.md#9-not-settled) stays open; this read does not silently create a durable habit profile.

The support and confirmation dimensions in section 4.1 are more honest than a universal confidence score. Independent sources must have independent authority. Support can order research. It cannot confirm or close anything. A later numeric score may rank candidates only after calibration against owner labels.

There are two kinds of closure:

- **Attention closure:** the expected travel window ends, so travel preparation and remarks stop.
- **World-state closure:** positive evidence or the user's word establishes return, cancellation, or relocation.

A passed date, no new receipts, or a return booking proves none of the second kind.

## 6. Cross-integration evidence and contradictions

Evidence from a company product has the same limits as every other source:

- A public product or company page proves what the page says about that product or company, not the user's relationship to it.
- A login or security mail in a connected inbox establishes the received notice, the account it names, and the event it states. It does not establish provider authenticity or account attribution without further evidence. It does not by itself prove employment, that the user logged in, or that the user works at the company.
- Sent mail, explicit user statements, provider-owned state, and verified organization evidence can support a stronger work interpretation. A name or domain match alone does not join two things.
- An unconnected company inbox is a named coverage gap. Alfred must not infer its contents or treat its silence as absence.

The gap dig is the successor to [ADR-0111 D4–D6](../decisions/ADR-0111-structured-workspace-memory-claims-sweep-curiosity.md#d4--a-reconciliation-sweep-writes-candidate-observations), not a wholly new mode. The old confidence × significance ordering, demand-time curiosity entry, live-provider-first order, dollar budget, and backfill envelope are prior art, not current law. The old category exclusions must not return: quiet receipts and FYI items are exactly where this work finds value.

**Contradictions are temporal events, and four times stay separate** (owner, 2026-11-30):

| Time | Meaning | What it decides |
| --- | --- | --- |
| **Asserted at** | When the user stated or confirmed the claim | Which evidence the user could have known |
| **Claim validity** | The period in which the claim holds; it can be unknown | Conflict |
| **Evidence happened time and validity** | When the event occurred, and the period of the state that the evidence describes | Conflict |
| **Received time** | When Alfred got the evidence | Only the order of work |

- Evidence whose validity ends before the claim's validity starts is history, not conflict.
- Evidence from before the assertion never supersedes the claim by itself.
- Evidence whose validity overlaps the claim, continues, or is unknown is a conflict candidate. Alfred holds both readings with their evidence. It does not silently treat the evidence as history, and it does not silently supersede.
- Received time never makes old evidence recent. A backfill from years ago that arrives today is still old evidence.

A confirmed claim with conflicting evidence opens a visible review. This is a proposed amendment to [memory.md §6](./memory.md#6-the-check-job), which currently also permits supersession followed by notification and revert. The settled rule remains until the owner approves that amendment. The time model above is approved direction and applies to both paths.

## 7. Review-before-memory for sensitive cross-record inferences

The address example is not merely a capture-coverage problem. There is no `home_address` claim key today. Unknown document-derived keys are rejected. Existing identity and location keys are Tier-B on the per-document path and require user-authored evidence (`packages/assistant/src/knowledge/fact-policy.ts`). Third-party receipts do not meet that rule.

The theory must separate:

1. **Authorship:** who wrote the evidence.
2. **Subject attribution:** whom the statement is about.
3. **Confirmation:** whether the user approved this exact statement and version.

A third-party receipt can contribute to attribution without satisfying per-document authorship. Relaxing that gate would reopen the old contact-location pollution. A `proposed` row is not a harmless alternative because readers already expose unconfirmed claims as weak evidence.

For addresses, durable health claims, household relationships, and similar cross-record identity inferences, this draft proposes **review-before-memory**:

1. Keep the leading hypothesis, alternatives, sources, and coverage in an internal journal or run note.
2. Use [ADR-0132](../decisions/ADR-0132-a-follow-up-is-a-proposal-that-carries-its-action.md) to propose one exact claim creation or supersession, with reason and raw sources.
3. Write no claim row on proposal, rejection, or lapse. Approval executes the exact action with user authority and `tool_approval` evidence.
4. Keep low-value hypotheses journal-only and generate no card.

This path needs a curated claim action; the existing memory-page create and edit functions are not generic tool actions. The action must verify the approved staging row and exact input, preserve unknown validity, and reject stale-row supersession. It also needs one open proposal per claim subject, stale-card invalidation when evidence changes, and attention batching.

**Rejection binds to a decision, not to a string.** A rejection records its authority, the canonical subject and action, the evidence lineage, its scope, and its time. Code checks every new proposal against these records before it reaches the user. Current `rejected_inferences` blocks only an exact `(key, valueSignature)`, so a reworded or normalized value passes it. The semantic match itself is open theory.

**Re-proposal rule (owner, 2026-11-30).** After a rejection or a lapse, Alfred proposes the same subject and action again only when material new evidence exists or the user makes a new request that needs it. A model-judged need does not count. This section owns the rule; other pages and the research note refer to it.

Until these controls exist, ship **journal-only correlation**, not a weaker memory write.

### 7.1 Proposed claims over time (owner, 2026-11-30)

**The record.** On 2026-11-30, production held 161 proposed claims. All came from the daily memory-extraction run, and 158 of them are `relationship:<email>` claims. Each has exactly one evidence link. No user confirmation or rejection has ever been recorded, because no review surface exists. In the last 30 days, the extraction read 600 of the 3,140 documents authored in that period.

**Unconfirmed is a lasting state, not a backlog.** A proposed claim stays usable as weak evidence with its label ([memory.md §9](./memory.md#9-not-settled)). Alfred does not ask the user about each one. The effort for a claim follows its use, in three tiers:

1. **Corroborate passively.** When the check job keeps a row and has read new independent evidence that supports it, it appends those evidence links to the row. Support grows over time with no extra model call, because the check already reads that evidence. Code verifies each appended id against the host-call ledger, as it does for every cited id. Repeats from one account or one sender are not independent. This never confirms a claim. It amends the `keep` verdict of [memory.md §6](./memory.md#6-the-check-job), which adds nothing today.
2. **Go deep only when needed.** A deeper search, and later live research, runs for a proposed claim only when a consumer depends on it (section 4.5). The cost follows use, not the number of rows.
3. **Ask last.** When a consumer needs the claim and the evidence cannot settle it, Alfred asks through the existing ask surfaces (section 3.1).

**Contradiction uses the existing check.** A row whose thing has new evidence enters the check job's work set ([memory.md §6](./memory.md#6-the-check-job)). The check cost thus follows new evidence, not the size of memory. Semantic matching is the model's judgment inside that set; no separate sweep over all rows is needed.

**Idle retirement.** An agent-concluded claim that stays unconfirmed, receives no new evidence, and has no recorded use for 90 days is retired with the reason `idle`. Retirement keeps the history. A later capture with new evidence can propose the claim again. A user-asserted or confirmed claim never retires for idleness. Idle retirement is a code rule from timestamps, not a model verdict, so the `max(3, 15%)` cap on model verdicts does not apply to it.

"Recorded use" needs code that records when a consumer cites a claim: a name resolution hit, a remark, a proposal, a draft, or a chat answer. Without that record, idle means only "no new evidence and no user action".

## 8. Ownership and attention

| Question | Owner |
| --- | --- |
| Whether a matter or gap has a useful consumer, within the consumer rule of section 4.5 | Model, with asked matters first |
| The leading hypothesis, alternatives, expected shape, and recurrence judgment | Model |
| Which stores and queries are relevant, and whether their results are semantically sufficient | Model |
| Whether fetched public content is credible for its question | Model |
| The outbound research request shape and its allowed destinations | Code |
| Source links, evidence ownership, the four times of section 6, and the host-call ledger | Code |
| Declared reach, available window, matched and read rows, completed pages, caps, truncation, and errors | Code |
| Mechanical coverage before a negative can affect behavior | Code |
| Stable IDs, source-occurrence idempotency, and decision fences | Code |
| The asked-watch lifecycle and its renewal question | Code |
| That each gap attempt leaves no runnable work | Code |
| Briefing eligibility from a remark's requestedness and sensitivity category | Code |
| Alfred's own outputs never become independent evidence | Code |
| Read surfaces, budgets, destinations, and versioning | Code |
| No hypothesis closes a loop, lowers a security label, or drives an action | Code |
| Durable identity or sensitive claims, corrections, rejections, forgetting, and consequential actions | User |

**One attention budget, named but not yet designed.** It spans briefing and next-chat remarks, approvals, and any future push of asks, results, or confirmations. It creates no journal-remark push surface. Independent per-surface caps would let one matter interrupt the user several times. The unit is one interruption about one underlying record: when the briefing and the next chat show the same remark, that is one interruption, not two. Asked-watch renewal questions come first (section 4.4). Verification asks from the reconcile queue use the same budget and the same surfaces: the briefing and the next chat. Live-chat questions that answer the user's turn remain distinct from unprompted interruptions. The reconciliation of the settled 3-remark cap ([journal.md §6](./journal.md#6-speak-and-what-happens-after)) and 5-ask cap (ADR-0121) with this budget is open.

## 9. Location-specific chat is a separate, small surface

Google Maps already owns place search, directions, navigation, opening hours, and live place details. Alfred does not need a Maps product for consolidation.

For a user-initiated question such as "find a pharmacy near me" or "directions to my hotel", the first path can use [Google Maps URLs](https://developers.google.com/maps/documentation/urls/quick-reference):

- A category-only search lets Google Maps search near the device location.
- A directions link can omit the origin, letting Google Maps use the device location when available.
- A place-specific answer uses the place the user named or selected and states that basis.

Thus this path needs no GPS read, Google API key, or raw coordinates in Alfred's model calls, chat history, or memory. Browser geolocation is a later option only when Alfred itself must compute with coordinates. It would be one-shot, user-initiated, excluded from home inference, and never a background tracker.

Structured Maps APIs enter only when Alfred must reason over results that a Maps link cannot provide. Their billing, quota, and privacy costs are a separate decision, not a dependency of consolidation.

## 10. How we know that it works

**Measure usefulness, not only safety.** A system that does nothing has zero unsupported durable writes and zero security downgrades. The gate therefore compares each slice with the existing path without a journal (demand-time gather only), on the same history, and measures:

- asked-watch completions and misses, including watches that ended without notice (must be zero);
- recall of the source rows the owner marked necessary, separately from final-link precision;
- false joins and correct abstentions;
- duplicate interruptions and semantic re-proposals after a rejection;
- owner-accepted useful outputs, and the cost for each one;
- unsupported durable writes and security-label changes (must be zero).

**Replay, then shadow, then a limited live slice.** Replay is strictly as-of: a run sees only the evidence received before its replay time. Replay can test mechanics and safety. It cannot show that a real interruption would have been welcome, because history holds no reaction to a remark that never appeared. Live shadow runs next and writes nothing the user sees. A limited live slice with longitudinal owner review comes last.

Each case names the theory section and the principle it protects ([ADR-0133 decision 1](../decisions/ADR-0133-evals-carry-the-product-direction-langfuse.md)). Eval cases are redacted Langfuse dataset items (ADR-0133 decision 2). The raw personal replay inputs that cases come from are a different thing; their durable home remains undecided. Public cases stay synthetic or redacted.

| Case | Protects |
| --- | --- |
| **Asked transaction:** a refund or an order the user asked Alfred to watch. Later evidence joins it; a passed date or silence does not close it; positive credit or delivery evidence does. A retry and a concurrent capture produce one matter. A user stop fences a late run. | §4.3, §4.4; principles 4, 5 |
| **The A56 case (offline security fixture):** order, delivery, setup, and sign-in echoes join correctly. An unrelated sign-in does not. A "no" answer triggers the security response. No label changes. | §1 error 1; principle 4 |
| **The hospital correlation case:** an internal candidate join is allowed; diagnosis, patient attribution, and durable health promotion are not. Same-time unrelated items and items for another person stay separate. The remark is not eligible for the briefing. | §4.2; principle 4 |
| **The address inference case:** the pass produces an owner-acceptable candidate or abstains. It does not "fill the address" as a required result. Contacts, hotels, workplaces, gifts, one-off destinations, and old homes are negative controls. | §5, §7; principle 5 |
| **Account activity for someone else:** a ride booked on the user's account for a parent in the home city while the user travels, and the user's account used by another person. Neither moves the user's location or counts as the user's act. | §5; principle 5 |
| **Travel:** a confirmed home city survives a short trip and its rides. A booking-free out-of-city cluster does not start relocation. Repeated episodes can form a destination pattern without becoming preference or home. | §5 |
| **Valid time:** a pre-assertion record with unknown validity stays conflicted; a pre-assertion record whose validity ended is history; an old backfill received today is not recent. | §6 |
| **Rejection and re-proposal:** a rejected inference reworded or normalized is blocked; the same inference with material new evidence or a new user request can return. | §7 |
| **Reconcile queue:** on a day with more new items than one batch can judge, every candidate is still judged later, and its age is visible. A kind outside the class list becomes `other`, not a silent drop. The same mail seen by tagging and by the pre-briefing pass gives one candidate. | §3.1, §3.2, §4.3 |
| **Proposed claims over time:** a second independent source is appended to a kept claim; repeats from one sender are not independent; an unconfirmed claim with no evidence, use, or user action for 90 days retires as `idle`; a confirmed claim never does. | §7.1 |
| **Gap termination:** a blocked gap is parked and not retried on the next run; a new store connection reopens it once. | §4.5 |
| **Company evidence:** a product login notice does not become employment or a user act. An unconnected inbox produces an explicit coverage gap. | §6 |
| **Closure:** passed dates can produce attention closure; blind reaches produce no closure. Positive evidence is required for world-state closure. | §4.1, §5 |
| **Maps links:** category searches contain no GPS, directions omit origin, and ambiguous place bases use the user's explicit choice. | §9 |

## 11. Theory state, code state, and order

| Part | Theory | Code | Gap |
| --- | --- | --- | --- |
| Ordinary-read autonomy and reversible internal work | Owner direction; ADR-0130 boundary must stay explicit | Partly built | Background passes must skip and record blocked reads |
| Matter, hypothesis, asked watch, and gap contracts | Draft | Not built | Storage for identity, fences, and the watch lifecycle is open |
| Journal-only correlation and recurring episode joins | Draft | Not built | Journal entries and the pre-briefing pass do not exist |
| Consumer-led gaps and coverage outcomes | Draft | Not built | Representation, queue, and budgets are open |
| Live research egress | Draft | Not built | Needs a host surface, privacy rule, and budget |
| Review-before-memory | Draft | Not built | Needs ADR-0132's action path, a curated claim action, and the rejection decision record |
| Temporal places and recurring destination patterns | Draft; pattern cache remains open | Not built | Needs owner-labelled replay |
| Valid-time conflict model | Owner direction (2026-11-30) | Not built | Claim and evidence rows must carry the four times |
| Maps URLs for user-initiated location questions | Proposed separate surface | Not built | No GPS or Maps API dependency |
| One reconcile queue and the open class list | Owner direction (2026-11-30) | Not built | Queue storage, producer hooks, the reconcile workflow, and `other` counts |
| Capture coverage | Draft | Not built | Coverage is defined over the reconcile queue: backlog, age, cost, and a capture-recall gate |
| Claim versions and rejection records | Settled | Built | Semantic rejection remains open |
| Proposed claims over time: corroboration, need-driven depth, idle retirement | Owner direction (2026-11-30); amends memory.md §6 | Not built | Needs the check job (#535) and a record of claim use |

Order of work:

1. Settle the section 4 contracts and the open decisions below that block the first slice. Define capture coverage over the reconcile queue, with its recall gate. The queue and its first producer (email tagging) can then replace the 20-document extraction pick as a separate slice.
2. Build asked journal entries and their source links for one asked transaction, such as refund initiation to positive credit evidence. No general gap dig, network research, item-opened matters, pattern cache, or claim creation.
3. Run as-of replay with the asked transaction, the A56 security fixture, false joins, late evidence, retries, stale work, rejection, and correct-silence cases. Then run live shadow.
4. Run one limited live loop: the briefing and the next chat refer to one underlying record, with correction, stop, rejection, and positive-evidence closure.
5. Test item-opened ordinary transactions only after the asked loop earns expansion. Then replay health, travel, recurring-destination, company-evidence, and closure cases before daily consolidation.
6. Add later authority separately: review-before-memory after its claim action and rejection controls exist; live research after its egress boundary exists. Maps URLs, multiple inboxes, structured Maps APIs, and faster schedules are separate slices.

**Stop condition.** If the asked loop does not produce owner-valued follow-through, stop. More memory machinery would amplify a failed loop, not repair it.

**Open owner decisions:**

- Retrieval at scale. The default is the raw records and their embeddings (mail chunks, chat exchanges, and Alfred's own summaries), a small confirmed profile that is always loaded, and on-demand search by time and matter. A cache or a new storage shape enters only after replay shows a retrieval miss or a cost problem.
- The meaning of forgetting: deletion of derived records, exclusion from future reads, or both, and its scope over entries, hypotheses, remarks, proposals, embeddings, and claims. The first journal slice needs at least the stop and reject fences of section 4.3.
- Gap representation and budgets, and the live-research surface.
- The claim action and its ontology, and the sensitive-claim confirmation surface.
- Contradiction review versus supersede-notify-revert (section 6).
- Shared attention accounting and its reconciliation with the settled caps.
- Remediation of sensitive values already present in public PR history (deferred by the owner, 2026-11-30).