# Consolidation: how a matter grows into durable memory

**Status: Draft, awaiting owner review (2026-11-29).** This page extends [journal.md](./journal.md) (matters) and [memory.md](./memory.md) (claims, the check job). It does not replace them. Nothing here is settled until the owner approves it.

Read first: [journal.md](./journal.md) §3 (what a matter is), [memory.md](./memory.md) §5–§6 (capture and the check job), and the principles in [README.md](./README.md#2-the-principles).

---

## 1. The job

**Alfred joins new evidence to the open matters of the user's life, and for each matter decides whether it ends, escalates, or becomes durable.** The user should never have to grant permission for this: it is read-side work, and read-side work runs autonomously and silently.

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

## 5. What the model owns, and what code owns

| Question | Owner |
| --- | --- |
| Is this matter worth opening, what is its expected shape, has the evidence outlived it | Model |
| The working interpretation and the alternative, each with cited evidence | Model |
| Whether to promote, demote, or keep watching | Model |
| Web research credibility metadata per claim ([memory.md](./memory.md) §5) | Model |
| Each entry and claim links to stored sources | Code |
| An unconfirmed interpretation never closes a loop, lowers a security label, or supports a factual statement in a draft | Code |
| Lookout lives, remark caps, asked-before-noticed (journal.md §6–§7) | Code |
| A promotion is proposed, never applied as confirmed | Code |
| Every version superseded, none deleted | Code |

## 6. How we know that it works

- **Back-test first.** Replay months of the owner's history through the correlate pass and read every matter it opens and every promotion it proposes. Each one the owner rejects is a labelled eval case; so is each escalation it missed (the capture_miss pattern, [memory.md](./memory.md) §6).
- **The Nov 28 hospital trail is the first named case**, alongside the A56 trail ([journal.md](./journal.md) §8).
- **Confirm latency.** A durable claim that waited weeks for a confirm the user never gave is a signal, not a fault — the report lists it.
- **A weekly report**, as for memory and the journal.

## 7. Theory state and code state

| Part | Theory | Code | The gap today |
| --- | --- | --- | --- |
| Read-side autonomy (no permission asks) | Settled (this page, owner 2026-11-29) | — | A behavior rule; it rides the surfaces that exist |
| Matter lifecycle (acute → escalating → durable, demotion) | Draft, in review | Not built | The journal entry store does not exist yet ([journal.md](./journal.md) §10) |
| Correlate + consolidate as the check job's second scope | Draft, in review | Not built | The check job itself is not built (#535); its Code Mode dependency is built |
| Capture coverage fix (the 20-doc/day pick) | Settled ([memory.md](./memory.md) §5) | Not built | First build slice; needs no new design |
| Versioning and supersede chains | Settled ([memory.md](./memory.md) §3) | Built | No gap |

## 8. Order of work

1. **Capture coverage fix** (settled theory, builds now): the extraction pick reaches the whole day's mail.
2. **Journal build, in the order of [journal.md](./journal.md) §11** — entries, back-test, pre-briefing pass.
3. **The check job, with matters as its second scope** (#535), so consolidation arrives with the check instead of after it.
4. Surfaces read the three time-scales: profile (durable), now section (acute), matters (open threads) — the context that user-authored workflows will read.
