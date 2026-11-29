# Consolidation: how a matter grows into durable memory

**Status: Draft, awaiting owner review (2026-11-29).** This page extends [journal.md](./journal.md) (matters) and [memory.md](./memory.md) (claims, the check job). It does not replace them. Nothing here is settled until the owner approves it.

Read first: [journal.md](./journal.md) §3 (what a matter is), [memory.md](./memory.md) §5–§6 (capture and the check job), and the principles in [README.md](./README.md#2-the-principles).

---

## 1. The job

**Alfred joins new evidence to the open matters of the user's life, and for each matter decides whether it ends, escalates, or becomes durable. It fills what the user model still cannot answer about the user's life.** The user should never have to grant permission for this: it is read-side work, and read-side work runs autonomously and silently.

The example that opened this page (owner, 2026-11-29, from prod data): two Uber round-trips home → Hospital Campus, Unit 6, Bhubaneswar on 2026-11-28 (10:42 and 16:11 IST), and a Netmeds order for CARTIGEN PRO processed the same evening (18:49 IST). Each item alone was `receipt`-class noise. Joined, they say something true about the user's life: a hospital matter, probably the user's own treatment, possibly a purchase for someone else. A year-earlier medicine order would have meant nothing. **Proximity carries the meaning.**

**Worst errors, in order:**

1. Alfred promotes a wrong interpretation into durable memory (a wrong durable health claim is the worst form).
2. Alfred escalates a matter on proximity alone, with no other evidence.
3. Alfred misses an escalation that the evidence showed (the matter that was "acute" in March and still open in June).
4. Alfred works loudly: research narrated, permission asked, remarks that say nothing.

## 2. Owner corrections baked in (2026-11-29)

- **Read-side autonomy.** Asking is a cost, and it is never spent on read-side work. Alfred researches, joins, and correlates without asking. Asks stay reserved for consequential actions and for genuine ambiguity that blocks a consequential step (ADR-0132). The user already knows what their medicine is for; "want me to look it up?" spends their attention to buy permission for a free action.
- **Assume the most probable, hold the alternative.** No blocking question decides between "for himself" and "for someone else." The matter records the working interpretation and the alternative, each citing its evidence. New evidence or one word from the user updates it. An unconfirmed interpretation never becomes load-bearing ([memory.md](./memory.md) §9 use rule): it can inform, but it cannot support a factual assertion in a draft, close a loop, or lower a security label.
- **Horizons are judged, not coded.** No code-owned expectation of how long a matter should last. The model judges each matter's expected shape from its evidence and general knowledge: a cold resolves in days and opens no matter at all (the importance gate, journal.md §4, already excludes it); a fracture follow-up runs weeks. Code keeps only the attention guarantees: lookout lives and remark caps (journal.md §6), unchanged.
- **Following up is wanted.** The owner intends the interfaces to get more conversational. Alfred may follow up on an open matter within a chat turn — a question is content there, not noise. The silence default and the 3-remark cap stay for *pushed* remarks only.
- **Everything is a version.** Settled in [memory.md](./memory.md) §3, restated because it is the point: a new value supersedes, nothing is deleted. The user's older address is not a correction to forget — it is context a personal assistant uses ("you moved since that delivery address"). The supersede chain is queryable history, and the check job's rules protect it (a user-asserted claim is superseded only by evidence dated after the user said it).
- **The user model digs for its own gaps, offline, and the gaps are model-judged.** The agent's tools can gather what extraction missed: an address lives scattered across receipts and delivery mails, and no document states it. So the user model holds its open gaps as facts of its own — questions about the user's life that no claim answers — and the correlate tier digs for them on the offline cadence (owner, 2026-11-29: no demand-time dig; the gap list is judged by the model, not a code-owned slot list, by principle 4).
- **A contradiction is an event, and time decides what it means.** Owner correction, 2026-11-29: facts can contradict with time, and the contradiction may not be obvious while integrations or context are missing. Evidence dated before a user-asserted claim is history, not conflict; recent evidence that contradicts a confirmed claim never supersedes silently — both readings are held with their evidence, and the change goes to a visible confirm. (Section 5.)

## 3. The shape: three tiers, one raw record

One copy of what came in, per [stores.md](./stores.md). The tiers differ in cost and cadence, not in stores.

| Tier | Cadence | Cost budget | Reads | Writes |
| --- | --- | --- | --- | --- |
| **Capture** | At ingest + daily | Cheap, bounded | New documents | Claims, name links, chat capture ([memory.md](./memory.md) §5). Known coverage hole: the 20-doc/day pick ([workflow-operations.ts](../../packages/assistant/src/knowledge/workflow-operations.ts)) — a build slice, settled theory, no new design needed. |
| **Correlate + consolidate** | Daily, offline | May be expensive; one user, small data | The whole raw record within a window: mail, activity, object state, chat, existing claims and matters | Matter joins, matter updates, escalations, promotions, demotions. Nothing the user sees directly. |
| **Act** | Briefing + chat | Bounded surfaces | The three read surfaces below | Remarks, asks (ADR-0132), profile updates after confirm |

**The fewest moving parts (principle 7):** the correlate+consolidate tier is not a third pipeline. It is the check job's scope grown by one kind of row. The check job ("dreaming", [memory.md](./memory.md) §6) already runs daily, offline, over claims; this page extends it to matters. The pre-briefing pass stays the fast net for new items (journal.md §5).

**Cadence (owner question, 2026-11-29): no new schedule.**

- **Correlate rides the pre-briefing pass (2×/day).** The pass already reads all new items since the last run, from every integration, and joins them to open lookouts and notes (journal.md §5). Joining evidence to matters is the same act. An hourly pass computes joins the user cannot see until the next briefing or chat anyway — "no net runs within minutes of an item" (journal.md §5) — so it buys latency the surfaces cannot carry, at ~12× the model calls.
- **Consolidate rides the daily check job.** Escalate, demote, and promote judge a matter's *accumulated* evidence, not its last hour. The check cadence, model, and row caps are settled ([memory.md](./memory.md) §6).
- **The hook:** when Alfred can speak first outside a turn (journal.md §9), remark latency becomes real and a fast net can return. The cadence question reopens only then, and only for correlate — consolidation stays daily.
- **Deterministic checks carry no model at all.** The MCP health fold runs in code with zero model calls (`verifyApprovedMcpHealth`), and its result reaches the briefing through the connection-notice path. The owner asked (2026-11-29) whether such checks should move to a cheaper model; the settled answer is stronger: they never had one.

## 4. The matter lifecycle

| Stage | Meaning | Example (the hospital matter) |
| --- | --- | --- |
| **Acute** | An event with an expected end, model-judged | "Two hospital trips Nov 28, med ordered same evening. Expected: resolves." |
| **Escalating** | Evidence outlives the expected shape | Refills, more visits, a second med in December. The check job sees evidence newer than the expectation and rewrites the working interpretation. |
| **Durable** | A state of the user's life | A proposed claim with an open `valid_until` — "user manages X since ~Nov 2026" — citing the full evidence trail, confirmed by the user once. |

Demotion is the same path in reverse: the medicine that never recurs retires the matter back toward noise, and the entry stays for recall ([journal.md](./journal.md) §3, nothing is deleted).

**Where sensitive content lives.** Episodic health information lives in the journal, never in `user_facts` (the write policy, [briefing.md](../reference/briefing.md), and the memory write policy). A durable health claim exists only after the user confirms it, and health is the case where the confirm should be a visible act on the memory page — not a side effect of a chat "yes".

## 5. The user model grows the same way

The correlate tier reads matters. It reads the user model too.

**A gap is a fact about the model, not a slot in a list.** A gap is a question about the user's life that no claim answers: where the user lives, who the people around the user are, what the user's weeks shape into. The model judges its own gaps from its failures and from the record — the mirror of the evidence map, which tells the model what it can find out; the gap list tells it what it does not yet know. There is no code-owned set of profile slots: a fixed list goes stale exactly the way a sender list does (principle 4).

**The enrichment dig.** When the check job runs, it reads the open gaps and, for each, runs a bounded read over the raw record it already reads for matters: mail, activity, receipts, chat, page snapshots. A finding is a proposed claim with cited evidence — agent-concluded, confirmed by the user like any claim ([memory.md](./memory.md) §5). The dig stays silent and asks no permission (§2, read-side autonomy). Cold start is the first gap-fill, and the mailbox and calendar as its inputs feed it ([README.md §3](./README.md#3-the-user-lifecycle), the open piece).

**Where the address example lands.** Two Uber round-trips and a Netmeds order carry delivery and pickup addresses; the capture pass reads one document at a time and so never writes "where the user lives." The gap list can. The dig joins the addresses across the record, proposes the most probable one as a claim, and holds the alternative with its evidence — the same shape as a matter's working interpretation (§2).

**Contradiction is the guard, not sensitivity.** Owner correction, 2026-11-29 (§2): a fact can contradict an older fact, and the contradiction can stay hidden until Alfred asserts the stale one. So:

- Evidence dated before a user-asserted claim is history, not conflict. An old receipt with another address says nothing against the current one.
- Recent evidence that contradicts a confirmed claim is its own event. The check job does not supersede silently: it holds both readings with their evidence and proposes the change for a visible confirm, the way a durable health claim confirms (§4).
- Until the user confirms, the use rule holds ([memory.md](./memory.md) §9): the unconfirmed reading informs, but it never supports a factual statement in a draft, closes a loop, or lowers a security label.

**What the record answers besides an address.** Owner ask, 2026-11-29: name the other classes the dig can infer that per-document capture cannot. Each class joins stores that exist today (verified against the schemas and reducers, 2026-11-29), and each rides a question group of the probe table:

| Class | The evidence it joins | The gap it fills |
| --- | --- | --- |
| Where the user lives and moves | Delivery and pickup addresses in receipts; calendar locations; the place lines the mail facts already copy; the account's timezone | Home address and home city. The fact ontology has no address key today; it gains one only as a proposed key at build time |
| Who the people around the user are | Correspondent history and the participant reducers; one delivery address with several names; family names in chat and mail | Reconciled with the cold-start keys ([resolution.md](./resolution.md) §12). The third-party rules hold as written: no dossier, no address for another person, the relation guard for minors (ADR-0031, [cold-start.md](../reference/cold-start.md)) |
| The user's work | The verified org-domain observation (`user_org_affiliation`); push and merge hours; sent-mail hours | Employer, work hours, the shape of the work week (Q-B) |
| Services and possessions | The vendor list the triage categories give; order, renewal, and insurance mails | What the user owns, subscribes to, and pays for |
| The shape of the user's weeks | Recurring charges, salary and rent dates, commute rhythms | Q-B patterns. The pattern-cache decision stays where [evidence-map.md §9](./evidence-map.md#9-not-settled) put it: after the first gather |
| Times in the future | Expiry, renewal, and refund dates, read as text — code parses no column ([stores.md §3](./stores.md#3-the-two-times)) | Money in flight, renewals, expiries. The surfaced path (lookouts, advance reminders) is parked, so this class reads and waits |

The dig reads the record and judges. It builds no stored graph of people or habits — the dropped projection is the reason ([stores.md §5](./stores.md#5-the-people-store): 434 runs, 133k rows, 0 edges).

**How the dig stays honest over time:**

- **It writes only through the claim path.** A finding is a `proposeFact` row: author `agent`, status `proposed`, evidence cited, and the fact policy's not-writable keys unwritten. The capture-hardening lesson is the floor: per-document capture once filled `home_city` with contacts' cities (241 junk rows of 921), and the dig must never reopen that failure. The join across the record plus the visible confirm is what separates the dig from that fault. The dig is the one path that mints new claim rows; the check job's own verdicts keep their never-creates rule ([memory.md](./memory.md) §6).
- **A rejection binds.** A user rejection writes the `rejected_inferences` row (built), the dig reads it before it proposes, and each rejection becomes a labelled eval case (principle 1).
- **A gap closes only with positive sight.** Months of readable mail with zero mentions is looked-and-found-nothing (the ADR-0135 rule) and closes the gap. A store whose reach is blind — the calendar persists only as briefing-window slices — keeps the gap open, with what was searched in the note. Absence over a blind reach never closes a gap (ADR-0048 decision D).
- **A new store reopens the blind searches.** When an integration connects, the reach facts grow, and the gaps whose search was blind are dug again. The hook is a connect domain event (today only the Google OAuth callback publishes one); it reopens the dig, it does not add a schedule (§3).
- **The proposals of one run are capped.** The check job's change cap (at most 3 or 15% of the work set, whichever is larger) bounds the proposals of one run, for the same reason: a model that finds half the profile missing is more likely to be wrong itself.
- **The gate is named before the first slice** (ADR-0133). The back-test runs as the check job's Code Mode read eval, with fake hosts and deterministic scorers, over the named cases: the Nov 28 receipts must fill the address; the A56 trail and the other named cases stay distinct.

## 6. What the model owns, and what code owns

| Question | Owner |
| --- | --- |
| Is this matter worth opening, what is its expected shape, has the evidence outlived it | Model |
| The working interpretation and the alternative, each with cited evidence | Model |
| Whether to promote, demote, or keep watching | Model |
| Which gaps the user model holds, and whether a gap is worth a dig | Model |
| Whether a searched reach was fully readable, so a "nothing" closes the gap | Model |
| Web research credibility metadata per claim ([memory.md](./memory.md) §5) | Model |
| Each entry and claim links to stored sources | Code |
| An unconfirmed interpretation never closes a loop, lowers a security label, or supports a factual statement in a draft | Code |
| Evidence dated before a user-asserted claim never starts a supersede | Code |
| A contradiction with a confirmed claim holds both readings and proposes; it never supersedes silently | Code |
| The dig proposes through `proposeFact` with the fact policy's not-writable keys unwritten; every proposal carries evidence | Code |
| A rejection writes `rejected_inferences` and the dig reads it before it proposes again | Code |
| Lookout lives, remark caps, asked-before-noticed (journal.md §6–§7) | Code |
| A promotion is proposed, never applied as confirmed | Code |
| Every version superseded, none deleted | Code |

## 7. How we know that it works

- **Back-test first.** Replay months of the owner's history through the correlate pass and read every matter it opens, every promotion it proposes, and every gap it fills. Each one the owner rejects is a labelled eval case; so is each escalation it missed (the capture_miss pattern, [memory.md](./memory.md) §6). The address gap is a named case: the back-test must fill it from the Nov 28 receipts alone.
- **The Nov 28 hospital trail is the first named case**, alongside the A56 trail ([journal.md](./journal.md) §8).
- **Confirm latency.** A durable claim that waited weeks for a confirm the user never gave is a signal, not a fault — the report lists it. So is a gap that stayed open across weeks of runs.
- **A weekly report**, as for memory and the journal.

## 8. Theory state and code state

| Part | Theory | Code | The gap today |
| --- | --- | --- | --- |
| Read-side autonomy (no permission asks) | Settled (this page, owner 2026-11-29) | — | A behavior rule; it rides the surfaces that exist |
| Matter lifecycle (acute → escalating → durable, demotion) | Draft, in review | Not built | The journal entry store does not exist yet ([journal.md](./journal.md) §10) |
| User-model gaps and the enrichment dig (contradiction guard included) | Draft, in review | Not built | Rides the check job (#535); the gap list starts as a prompt fact, not a table. No address fact key exists; the connect-reopen event is not published |
| Correlate + consolidate as the check job's second scope | Draft, in review | Not built | The check job itself is not built (#535); its Code Mode dependency is built |
| Capture coverage fix (the 20-doc/day pick) | Settled ([memory.md](./memory.md) §5) | Not built | First build slice; needs no new design |
| Versioning and supersede chains | Settled ([memory.md](./memory.md) §3) | Built | No gap |

## 9. Order of work

1. **Capture coverage fix** (settled theory, builds now): the extraction pick reaches the whole day's mail.
2. **Journal build, in the order of [journal.md](./journal.md) §11** — entries, back-test, pre-briefing pass.
3. **The check job, with matters and user-model gaps as its two scopes** (#535), so consolidation arrives with the check instead of after it. The connect event that reopens blind searches rides the same slice.
4. Surfaces read the three time-scales: profile (durable), now section (acute), matters (open threads) — the context that user-authored workflows will read.
