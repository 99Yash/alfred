# Research: can Alfred decide correctly when to surface, weigh, or drop a loop?

**Date:** 2026-12-09
**Question:** The morning briefing of 2026-12-09 said that a renewal payment failed. A receipt in the same window showed that the payment was made. Is a correct mechanism possible on the current substrate, which primitives are missing or wrong, and what changed since the time when the owner saw payment notices cleared correctly?
**Method:** code read with `path:line`; `git log -p` on the briefing, loop, and triage files from October to today; read-only SQL on production through a Railway tunnel (closed after use, nothing written); primary-source web pages for prior art. Vendor documentation is labeled as guidance. Absent evidence is written as "no primary evidence found".
**Scope note:** this is theory research. It proposes no code. AGENTS.md says to build only on settled theory, and `docs/plans/triage-theory-v1.md:228` says that loop closing "needs its own session". Section 8 lists the questions that only the owner can settle. Section 9 lists what I did not verify.

## 1. Summary

**The short answer.** A correct mechanism is possible on the existing stores (`documents`, `observations`, `integration_objects`). It is not possible with the primitive that is built. The built primitive is "a loop is an `integration_objects` row that a loud mail names with a vendor key". That primitive can represent GitHub pull requests and Railway build targets, and nothing else. For every other loop type, the composer model is the only decider. Most of the replacement is already decided on paper in ADR-0122 and is not built. ADR-0122 has one hole, and the incident of 2026-12-09 falls into it: an ask with no key.

**Eight findings that change the plan:**

1. **The loop mechanism has run on an empty set for four weeks.** `loop_verification_runs` has 64 rows. Since 2026-11-12, `thing_count` is 0 on every run except four days (2026-11-27 to 2026-11-30, two pull requests). The last live read was on 2026-11-11. On 2026-12-09 the composer called `list_loops` and received `[]` (transcript of `run_fsunmvvu878c`). The input still reported its provenance as `live` (`packages/assistant/src/briefings/gather.ts:507`). An empty set and a set that covers nothing look the same.
2. **No structure ever cleared a payment in a briefing. The memory of "it worked" is composer discretion.** All 35 entries of `briefings.closed_loops` in 151 briefings are GitHub pull requests or the Railway mail "Build failed for alfred". None is a payment. On 2026-09-24 the evening briefing said the opposite of a clearance: "The Railway $6.17 payment loop from this morning remains unverifiable: a receipt arrived today, but there's no deterministic work-object key." See section 3.
3. **The 2026-11-24 success and the 2026-12-09 failure ran on the same rules.** The prompt diff between the two dates only adds text. No rule about a receipt and its demand existed on either date. Two things differed. The composer model changed from `gpt-6-luna` to `claude-haiku-5-5` on 2026-11-25 (commit `2c73512bf`). The shape of the window also differed: on 2026-11-24 the ask was in the morning briefing and the receipt arrived later, and on 2026-12-09 both arrived 134 seconds apart in one window. Haiku made the correct cross-briefing join on 2026-12-03 (Voyage AI), so the model alone does not explain the failure.
4. **Loudness gates evidence.** One SQL filter admits only `urgent`, `action`, and `reply` mail to the loop set (`packages/assistant/src/knowledge/loop-set.ts:35`, `:90`). The same filter decides what can open a loop and what can be evidence about it. A receipt, a "done" mail, and an `fyi` recovery notice are quiet by definition, so they can never close anything. ADR-0122 already says this: "Today only a loud mail can open a loop, and no mail can close one" (`docs/decisions/ADR-0122-sources-state-facts-and-pointers-and-a-loop-carries-its-proof.md:165`).
5. **The two gates of the opener have an almost empty intersection.** A mail enters the set only if it is loud and it carries a vendor key. In production, 464 of 479 `fyi` interpretation rows carry a key (GitHub notifications), and 0 of 13 `urgent` rows carry one. Since 2026-11-18, about 45 threads got a loud label, 11 of them got an interpretation row, and 3 of those rows carry a key.
6. **ADR-0122 fixes findings 4 and 5 but cannot represent this incident.** Decisions 3c and 3d key every loop by a thing: a domain and a URL or an id (`ADR-0122…md:328-339`, `:381-391`). The dunning notice has no id. The receipt has a different sender domain and its own number. An ask with no key goes to a "matter" with a "lookout" in the memory theory (`docs/theory/memory.md:267-268`, `:422-426`). That is not built, no issue tracks it, and its timing against the morning briefing is open (`docs/theory/memory.md:518`).
7. **Prompt rules for one class do not transfer to the next class.** On 2026-12-05 the prompt got the rule "a failure notice is an event, not the current state". Its text names a failed CI run, a failed deploy, and a fired alarm (`packages/assistant/src/briefings/agent/prompt.ts:60`). Four days later the composer made the same error on a failed payment. This is direct evidence for the owner's view that a patch from examples does not hold.
8. **"Should this surface at all" has no input.** The Railway security-patch mail says that the patch runs in the next maintenance window and that data is not affected. The briefing led with it and the subject said "needs your call". No field tells any step what happens if the user does nothing, or by when. See section 4.2.

**The three questions of the owner, answered:**

- **(a) Do the current primitives suffice with better wiring?** No. To add `receipt` to `LOOP_CATEGORIES` changes nothing: the receipt has no key, so it names no thing, so it resolves to nothing. Section 6.1.
- **(b) Which primitive is wrong, and what replaces it?** Three are wrong: the opener (a triage label), the identity (a vendor key that must resolve to a row), and the owner of the verdict (the composer, for everything outside `list_loops`). The replacement is the pointer, the cited verdict, and the check log of ADR-0122, with one change: the unit is the **ask**, and a thing key is optional. Section 6.2.
- **(c) What is the trivial thing?** The owner's hypothesis is correct in direction and too narrow. The trivial fact is finding 4: evidence is filtered by loudness. The second trivial fact is finding 1: the set is empty and nothing says so. Section 6.3.

**Recommended first slice:** no behavior change. Replay the stored run of 2026-12-09 as an eval case, with the cases of section 3.3, and add one coverage statement to the loop input: loud mails in the window, mails with a pointer, things in the set. Both need the owner's agreement (AGENTS.md: ask before a test). Section 7.

## 2. The current mechanism, end to end

### 2.1 Evidence classes that exist today

| Class | Writer | Store | Can it set a state? | Can it close a loop? |
| --- | --- | --- | --- | --- |
| Provider push or poll (GitHub webhook) | reducers behind `objectStateStore.applyEvents` | `integration_objects` | Yes | Yes, through `closesOpenAsk` |
| Live read of `verifyLoops` | `LOOP_VERIFIERS` (`packages/assistant/src/connections/verified-pull/loop-verifiers.ts:290-304`) | `integration_objects` | Yes | Yes |
| Verified pull and approved MCP health read, folded before `verifyLoops` | gather (`packages/assistant/src/briefings/gather.ts:376-416`) | `integration_objects` | Yes | Yes, as a read of this run (`packages/assistant/src/knowledge/loop-ambiguity.ts:49-52`) |
| Mail link (`email_interpretation`) | triage (`packages/assistant/src/triage/object-links.ts:143-191`) | `observations` | No | No. It only points |
| Open todo | user or agent | `todos` | No | No. It only points (`packages/assistant/src/knowledge/loop-set.ts:150-173`) |
| Mail in the briefing window | Gmail ingest | `documents` | No | Only at the discretion of the composer |
| Prior briefings | composer | `briefings` | No | Only at the discretion of the composer |

The live verifiers exist for three kinds only: `github.pull_request`, `railway.deployment_target`, and `vercel.deployment_target` (`loop-verifiers.ts:290-304`). The Vercel kind declares an empty `closesAskOn`, so a Vercel thing is not a loop (`packages/contracts/src/integration-objects.ts:476-482`; ADR-0120 decision 1 amendment, `docs/decisions/ADR-0120-a-loop-is-a-tracked-thing-and-verify-loops-reads-the-store-first.md:27`).

ADR-0120 decision 2 says that a mail from the service itself is a provider fact, with the failed payment at Voyage AI as its example (`ADR-0120…md:29-31`). That is slice 4 of ADR-0120, and it is not built (`ADR-0120…md:136`).

### 2.2 Identity and reconciliation that exist today

- **Capture.** Triage proposes keys with the vendor grammars (`proposeReconcileCandidates`, `packages/assistant/src/connections/object-state/reconcile.ts:107`) and collects the links of the sender's own service (`storedProviderLinks`, `object-links.ts:213-238`). A mail with no key and no link writes no row: the result is `no_link` (`object-links.ts:149`).
- **One row for each message.** The family key is `gmail:interpretation:<account>:<messageId>`, with head dedup (`object-links.ts:181`, `:199-205`).
- **Resolution at read time.** `collectThings` resolves the stored keys against `integration_objects` (`loop-set.ts:185-289`). A `nomination` match points to nothing (`loop-set.ts:214-216`). An exact key with no row gets a read only when a verifier accepts that key kind (`loop-set.ts:249-273`).
- **Kind gate.** Only a kind with a non-empty `closesAskOn` is a loop kind (`loop-set.ts:176-178`).
- **A second identity for repetition.** `previouslySurfaced` uses `deriveLoopKey` on the subject and the sender (`packages/assistant/src/briefings/read.ts:278-298`; `packages/contracts/src/loop-key.ts:121-151`). It is a separate vendor grammar. ADR-0122 lists it as one of four provider lists that disagree (`ADR-0122…md:14`).
- **A third identity for payments.** `packages/assistant/src/tasks/payment-reconciler.ts:95-165` matches a receipt to an earlier payment mail by Stripe account id, currency, and amount in a 48-hour window. More than one candidate is `ambiguous` and nothing closes (`payment-reconciler.ts:157-162`). It dismisses a suggested todo only. It is the one receipt-to-demand matcher in the repo. See section 3.2.

### 2.3 Where the surface or drop decision is made

| Step | Kind | What it decides | Where |
| --- | --- | --- | --- |
| Triage label | Model | Loud or quiet. Sets the bucket and the loop admission | `docs/theory/triage.md:33-51` |
| Bucket and cap | Gate (code) | Five buckets reach the composer, 8 items each. `receipt` is one of them | `gather.ts:101-107`, `:240` |
| Sender suppression | Gate (code) | A standing instruction removes a sender | `gather.ts` digest |
| Closed-loop drop | Gate (code) | Drops a loud mail when every thing it names is `closed` | `gather.ts:525-557`; `packages/assistant/src/knowledge/loop-items.ts:72-79` |
| Footprint | Weigh (code) | Demotes a provider broadcast outside the user's world | `packages/assistant/src/briefings/footprint.ts:17-23` |
| Demand score and quiet morning | Gate (code) | Suppresses a morning with no demand, before any model call | `packages/assistant/src/briefings/workflow-operations.ts:325`, `:384-387` |
| Loop verdict | Gate (code) | `open`, `closed`, `unverified` for each thing | `loop-items.ts:171-184` |
| Rank and select | Composer (model) | Everything else: which items appear, in which order, with which claim | `prompt.ts:44-56`, `:96-104` |
| Open-ask guard | Gate (code) | After compose: a closed object must not read as an open ask | `packages/assistant/src/briefings/open-ask-guard.ts:66`, `:140` |

For a mail that names no stored thing, only the first two rows and the composer row apply. The composer reads a flat list with no bodies (`prompt.ts:127`) and is told to use `read_email` "sparingly" (`prompt.ts:128`). The prompt ranks a "routine receipt" as "at most one trailing clause, or the drop" (`prompt.ts:56`).

The verdicts of `verifyLoops` are not stored. `briefings.gather` holds `email.categories` only (`gather.ts:708-710`), and `loops` is returned beside it (`gather.ts:726-727`). `loop_verification_runs` holds counts. ADR-0122 states the same gap: "No record explains a verdict" (`ADR-0122…md:18`).

## 3. The regression

### 3.1 What the history shows

| Date | Change | Effect on payment and receipt handling |
| --- | --- | --- |
| 2026-09-24 | `26907133e` adds `payment-reconciler.ts` | A receipt can dismiss a suggested payment todo. It does not touch the briefing |
| 2026-11-06 | `3f391be74` ADR-0120 slice 2: `verifyLoops` replaces the gather-time match | The set is now loud mail with a stored key. The gather no longer drops a `payment` mail whose object closed (`ADR-0120…md:50`) |
| 2026-11-17 | `8fc3c7bb2` nine labels | `payment` becomes `receipt`. `decideTriageTodo` "mints nothing" (`docs/plans/triage-theory-v1.md:136`), so the receipt-to-todo path has no todo to act on |
| 2026-11-25 | `2c73512bf` background route moves to Claude Haiku 5.5 | The composer model changes. No prompt rule changes |
| 2026-12-05 | `ec0d6c45e` failure-notice rule; `867fdd2f6` CI suites of each branch | Rules for CI, deploy, and alarm only (`prompt.ts:58-65`) |

The diff of `prompt.ts` from the commit before 2026-11-24 to `HEAD` has no removed rule about receipts, payments, or loops. It adds the failure-notice section, the tense-and-certainty section, the footprint section, and a day-naming rule. `loops.ts`, `loop-set.ts`, and `object-links.ts` have no diff in that range.

### 3.2 Why the owner remembers that it worked

Three production facts explain the memory. None is a structural clearance in a briefing.

- **A todo existed in September.** The todo "Confirm $6.17 payment to Railway Corporation" was created on 2026-09-23 and dismissed on 2026-09-25 by the actor `user`. No `todo_events` row has a `cause` value, so the reconciler has no recorded match in production. All 54 todos are from September. No todo was created after that.
- **The composer joined a receipt to an earlier briefing three times that I found.** 2026-11-24 evening (Railway $7.22, `gpt-6-luna`), 2026-12-03 evening (Voyage AI $0.74, `claude-haiku-5-5`), and the hedged case of 2026-09-24 above.
- **`closed_loops` was non-zero on 15 days until 2026-11-09.** Every entry is a GitHub pull request or a Railway build target. These came from October mails that triage labelled `action_needed`. Since about 2026-11-02 the GitHub notification mails get `fyi`, so they do not enter the set (weekly counts: 26 of 29 `action_needed` rows had a key in the week of 2026-10-26, and 0 of 4 in the week of 2026-11-02). The 30-day first window of ADR-0120 kept the October rows in the set until about 2026-11-11.

### 3.3 Why 2026-12-09 failed: structural and discretionary parts

**Structural (true on every run since 2026-11-06):**

- The dunning notice (`urgent`) has no vendor key, so triage wrote no `email_interpretation` row (`object-links.ts:149`).
- The receipt is `receipt`, so `readLoopMails` cannot read it (`loop-set.ts:90`).
- No `integration_objects` kind exists for an invoice, a subscription, or a payment. The production table holds only GitHub, Railway, and Vercel kinds.
- No step pairs two mails of one window. Every closure path compares a stored state with a mail, or a prior briefing with the present.

**Discretionary (the composer, on this run):**

- It received both items from `list_emails_since`. The notice had the band `demanding` and the label `urgent`. The receipt had the band `normal`.
- The snippet of the receipt held no content (preheader padding only). The paid fact was only in `triageRationale`: "a US$8.00 monthly subscription charge paid successfully on 8 December 2026".
- The sender domains differ: `console.opencode.ai` for the notice and `anoma.ly` for the receipt. The receipt does not name the plan.
- It did not call `read_email`. Its tool calls were `list_prior_briefings`, `list_emails_since`, `list_loops`, `get_day_shape`, `list_calendar_events`, and `dump_briefing`.
- It changed a conditional statement ("ends … unless it does") into an assertion, against `prompt.ts:67-69`.

**The difference from the successes.** On 2026-11-24 and 2026-12-03 the ask had been surfaced in the earlier briefing. Step 1 of each slot tells the composer to close what the earlier briefing flagged (`prompt.ts:163`, `:182`). On 2026-12-09 no earlier briefing held the ask, so no instruction asked for the pairing. With three cases I cannot separate the effect of the model from the effect of the window shape.

**Answer.** The prompt's receipt and loop rules did not change. The loop-set rules did not change after 2026-11-07. The Nov 24 success was composer discretion with no structural support. The structure became weaker in two steps before that date (2026-11-06 and 2026-11-17), and the composer model changed one day after it.

## 4. The problem space

### 4.1 Loop types, their evidence, and what a correct verdict needs

| Loop type | Evidence in Alfred today | Structurally impossible today | A correct verdict needs |
| --- | --- | --- | --- |
| Payment due, then paid | Two mails, often two senders, no shared id. `payment-reconciler.ts` matches account, currency, amount | No thing, no pointer, receipt cannot enter the set | The ask as the unit; later mail of any label as evidence; a judged pairing with cites |
| Subscription expiry with renewal off | One or more notices (the OpenCode notices of 2026-12-02 and 2026-12-08) | Same as above. Also no deadline field | The ask with its deadline and its default outcome |
| Provider maintenance window (the Railway patch) | One mail that states the default outcome itself | No field for "what happens with no action" | The default outcome in the source's words, so the weigh step can read it |
| Infra volume or project deletion | One mail with provider links and no key (2026-11-18, two rows, `keys: []`) | The link is a `nomination`, so it points to nothing (`loop-set.ts:214-216`) | A live read of the provider (Railway MCP), or `unverified` with a visible cause |
| Deploy failure and recovery | Railway and Vercel target rows (last update 2026-11-11 and 2026-11-06) | ADR-0122 amendment 2026-12-04: a deploy is a live read, not a loop (`ADR-0122…md:378`) | The live read at compose time (harness step 3) |
| CI failure and recovery | `ci_target` rows from webhooks; `DayShape.ciTargets` since 2026-12-05 | `ci_target` has no verifier (`loop-verifiers.ts:293-295`). The mail is `fyi` | The stored suites (built), stated as a fact of the run |
| PR review wait | `pull_request` rows, live read | Nothing. This is the one type that works | The ask ("review") and not the state: ADR-0122 says a review ask closes on a submitted review while the PR is open (`ADR-0122…md` decision 3c) |
| Third-party deadline (application closes 2026-12-12) | One mail from a person | No thing, no deadline field, no way to close | The ask with its deadline; closure by the user's own act (a sent mail) or the user's word |
| Integration migration cutoff (Prisma Accelerate) | Two mails (2026-11-25, 2026-12-04). Named in 24 briefings from 2026-11-25 to 2026-12-09 | No verdict history, so no decay. The recurrence-decay principle (`CONTEXT.md:337`) is not in `prompt.ts` | A stored proof for each run; "surfaced N times with no new evidence" as an input; closure by a read or the user's word |
| Cross-source duplicate | Linear mails that restate GitHub events ("Linear checks failed: …", "… requested your review") are in `documents` | Two vendor grammars give two keys. Nothing links them | A link fact from the source that owns the link (`Fact.links`, `ADR-0122…md:124`), then one loop |

Eight of ten rows have no structural path today. The two that have one are the pull request row and the CI row.

### 4.2 "Should this surface at all" is a separate decision from "is this closed"

Three of the items in the briefing of 2026-12-09 were not closure errors:

- The Railway patch needs no act. The briefing led with it.
- The Prisma cutoff was named in 24 of the 28 briefings from 2026-11-25 to 2026-12-09.
- The application deadline is a real ask with a date, and it was fourth.

ADR-0121 names the right question in its title: triage labels what it costs to ignore a thread. The label has two levels of loudness. It does not carry the three facts that the weigh step needs: **what the evidence asks**, **by when**, and **what happens if the user does nothing**. The mail states all three in its own words. No step extracts them, so the composer derives them again on each run from a snippet.

## 5. Prior art that changes the design

| Source | What it says | Consequence for Alfred |
| --- | --- | --- |
| [PagerDuty Events API v2, alert events](https://docs.pagerduty.com/developer/send-alert-event) (vendor reference) | `event_action` is `trigger`, `acknowledge`, or `resolve`. `dedup_key` is the "deduplication key for correlating triggers and resolves" | A key join works only when the closer carries the key of the opener. Mail does not do that. The receipt of 2026-12-08 carries its own number and not an id from the notice. A key cannot be the only identity |
| [Alertmanager configuration](https://prometheus.io/docs/alerting/latest/configuration/) (project reference) | `resolve_timeout`: when an alert has no `EndsAt`, "after this time passes it can declare the alert as resolved if it has not been updated". The email receiver has `send_resolved` default `false` | In alerting, absence resolves, because the source states the condition again on each interval. Mail states one event. So "absence never closes" is correct for mail, and a live read is the only way to get a current state. The default also confirms that most systems send no mail on recovery |
| [Alertmanager concepts](https://prometheus.io/docs/alerting/latest/alertmanager/) (project reference) | Grouping puts alerts of a similar nature in one notification. Inhibition suppresses a notification while another alert fires, with equal labels | The two operations that Alfred lacks have names: group (duplicates) and inhibit (a receipt mutes its notice). Both work on labels that the source sets. In mail, a model must supply the pairing |
| [Stripe, how invoicing works](https://docs.stripe.com/invoicing/overview) (vendor reference) | An invoice goes `draft`, `open`, then `paid`, `void`, or `uncollectible`. A failed payment leaves it `open`. A paid invoice can go back to `open` | The thing is the invoice, and the notice and the receipt are two events of it. `paid` is not absorbing. Alfred sees neither the invoice nor its id, so the pairing is a judgment over two mails |
| [Linear, GitHub integration](https://linear.app/docs/github) (vendor reference) | Issue sync is configured for each repository and team, one-way or two-way, and creates "a synced copy". A PR links by branch name or a magic word. Linear closes a linked PR when its issue is cancelled | The owner of the link states the link. Alfred must take the link as a fact from that source and must not infer it from similar titles |
| [Kubernetes API conventions, conditions](https://github.com/kubernetes/community/blob/master/contributors/devel/sig-architecture/api-conventions.md) (project convention) | A condition status is `True`, `False`, or `Unknown`, with `lastTransitionTime` and `observedGeneration`. A controller writes its condition on the first visit, "even if the status is Unknown" | Alfred has the three values and the time. It lacks the rule of the first visit: a loud mail with no thing gets no verdict today. ADR-0122 rule 3 ("absence is a cause", `ADR-0122…md:443`) is the same rule |
| [Gmail markup, Invoice](https://developers.google.com/workspace/gmail/markup/reference/invoice) (vendor reference) | A sender can embed `paymentStatus`, `paymentDue`, `accountId`, and `totalPaymentDue` | A typed evidence class can exist in `documents.raw` for some senders. I did not check whether any production mail carries it |
| [Google SRE book, Monitoring Distributed Systems](https://sre.google/sre-book/monitoring-distributed-systems/) (practice guidance) | "Every page should be actionable." One test question: "Will I ever be able to ignore this alert, knowing it's benign?" | This is the default-outcome question of section 4.2. The Railway patch fails it in the mail's own words |

For urgency calibration in a personal assistant (when to interrupt, under uncertainty), no primary evidence was read in this session. I fetched Horvitz, "Principles of Mixed-Initiative User Interfaces" (CHI 1999) and could not extract its text, so I make no claim from it.

## 6. The proposed mechanism

### 6.1 (a) Better wiring does not suffice

Each wiring fix was checked against the incident:

- **Add `receipt` to `LOOP_CATEGORIES`.** The receipt has no key (0 of 4 `payment` rows in production have one), so `object-links.ts:149` writes no row. No effect.
- **Write a row for a mail with no key.** The row has no target, so `collectThings` finds no thing. No effect on the verdict.
- **Add a payment kind and a mail reducer (ADR-0120 slice 4).** The notice and the receipt need one identity. Their senders differ and they share no id. The reducer cannot fold them into one row without the pairing judgment, and that judgment is the missing part.
- **Give the composer a rule for receipts.** Finding 7: the rule of 2026-12-05 for CI did not transfer. The composer also stays the only owner of the verdict, with no record.

### 6.2 (b) The wrong primitives and their replacements

| Wrong today | Why | Replacement | Status |
| --- | --- | --- | --- |
| The opener is a triage label | The label is loudness. It also filters evidence | A pointer with a stance (`opens`, `closes`, `mentions`), an ask, and a quote, for mail of every label | Decided in ADR-0122 decision 3 and 3c (`ADR-0122…md:165`, `:341-352`). Not built |
| The identity is a vendor key that must resolve to a row | Eight of ten loop types have no key or no row | **The ask is the unit.** A thing key is optional. When it exists, it joins asks and gives a live read | **Not decided. ADR-0122 decision 3d says the opposite** (`ADR-0122…md:381-391`). Question 1 of section 8 |
| The composer owns the verdict for everything outside `list_loops` | No record, no replay, no check. Each run decides again | A judged verdict with cites that code checks, stored in a check log, one family for each loop | Decided in ADR-0122 decisions 3c and 5 (`ADR-0122…md:363-370`, `:449`). Not built |
| Nothing carries the deadline and the default outcome | The weigh step has no input (section 4.2) | Two more fields on the ask, in the source's words | New. Question 4 of section 8 |
| The loop input reports `live` when it covers nothing | Finding 1 | A coverage statement in the ADR-0117 style | New, small. Section 7 slice 1 |

**The rules that stay.** One owning module gives the verdict (`verifyLoops`), and the composer reads it and does not decide it again. Code parses the model output at the boundary and checks each cite: the cited row exists, belongs to the loop, holds the quoted words, and is later than the ask. Absence never closes (ADR-0048 decision D, `docs/decisions/ADR-0048-briefing-v3-open-loop-unit-discretionary.md:59`). One piece of evidence can change zero or several loops, as one receipt gives zero or several deltas in ADR-0103 (`docs/decisions/ADR-0103-work-object-reconciliation-projects-receipts-and-resolves-evidence.md:10`).

**Why the ask and not the thing.** ADR-0122 already gives the reason: "A loop closes on the ask, not on the state of the thing" (decision 3c, `ADR-0122…md:321`). Its example is a review ask that closes while the PR stays open. The payment case is the same statement from the other side: the ask "pay for next month" closes on a receipt, and no thing with a key exists in Alfred's sight. Decision 3d removed the keyless target because a matter from chat has no source that owns it. A mail ask is different: the mail is stored evidence with an authenticated sender, and the later mail is stored evidence too. The authority rule needs a new form for this case (question 2).

**A verdict for evidence that answers an ask without a provider fact.** A receipt from a different domain is not a fact from the owner of a thing. Under "demote, never bury" (`CONTEXT.md:21`), the safe output is not a silent drop and not an assertion. It is an attributed statement: the notice at 13:36 said the payment failed, and a receipt at 13:38 shows a payment of US$8.00. Both errors are then cheap. Whether this is a fourth verdict or a cause on `closed` is question 3.

### 6.3 (c) The trivial thing

The owner's hypothesis: something small, for example receipts never join the loop set.

- **Correct:** receipts never join the set (`loop-set.ts:35-39`), and this is by construction, not by oversight. ADR-0120 decision 4 bounds the set to three loud categories to bound the live reads (`ADR-0120…md:50`).
- **Too narrow:** the general form is that one filter serves two jobs. It selects what may open a loop, and it selects what may count as evidence. Closing evidence is quiet almost by definition: "money moved, and nothing went wrong" is the definition of the Receipt label (`docs/theory/triage.md:43`).
- **Not sufficient:** with the filter removed, the receipt still names nothing (section 6.1).
- **The second trivial thing:** the set has been empty since 2026-11-12, and no output shows it.

So the smallest true statement is: **evidence admission must not depend on loudness, and an empty loop set must say what it did not cover.** Both are small. Neither one closes the incident alone. The pairing judgment and its stored proof are the real work.

## 7. Build order

Each slice needs the theory of section 8 settled first, except slice 1.

1. **Measure, with no behavior change.** (a) Eval cases from stored runs. The composer's tool calls and results are in the run transcript since 2026-12-05 (`ca004e7c2`), so the run of 2026-12-09 can be replayed. Add the cross-briefing successes (2026-11-24, 2026-12-03), the Railway patch, and the Prisma sequence. The eval `No stale repeat` already has this form (`docs/theory/harness.md:39`). (b) One coverage statement on the loop input: loud mails in the window, mails with a pointer, things in the set, verdicts by cause. Today that line would read 3 loud mails, 0 pointers, 0 things. The owner must agree to the eval cases.
2. **A pointer for every triaged mail, with a stance.** This is ADR-0122 slice 3 joined with the stance part of slice 6. A loud mail with no key gets a pointer with its ask and its quote. A quiet mail that reports a completed event gets `closes`. The writer keeps a mail with no grounded target as evidence with an empty list (`ADR-0122…md:248`).
3. **The judged verdict and the check log, for mail evidence only.** This is ADR-0122 slice 4 without the reads. For each open ask with new evidence, one cheap model call gives the verdict and its cites, code checks the cites, and the proof is stored. The composer gets the proofs and loses the right to contradict one. The open-ask guard (`open-ask-guard.ts:140`) extends from closed objects to answered asks. This slice alone would have changed the output of 2026-12-09.
4. **The deadline and the default outcome on the ask**, and the weigh rule that reads them.
5. **Live reads** through Code Mode when the briefing moves onto the harness (`docs/theory/harness.md:362`): Railway, GitHub, and each MCP source.
6. **Recurrence from the check log:** an ask surfaced N times with no new evidence decays (`CONTEXT.md:337`).
7. **Removal:** `LOOP_CATEGORIES`, the vendor grammars, `deriveLoopKey` for `previouslySurfaced`, and `payment-reconciler.ts`, each after its replacement holds on the eval cases.

## 8. Questions that only the owner can settle

1. **Is an ask with no thing key a loop or a matter?** ADR-0122 decision 3d says a loop is always a thing. The memory theory gives the keyless case to an item-opened matter with a lookout, written by the nightly pass. This research recommends that a mail ask is a loop keyed by its opening evidence, because the briefing needs the verdict in the same run and the nightly pass has no settled time against the morning briefing (`docs/theory/memory.md:518`). The other choice is to build the nightly pass first and run it before each briefing.
2. **Who may close a mail-only ask?** Check 1 of decision 3c ("only the source that owns the thing, or the user") applies to built-in integrations only since 2026-12-04 (`ADR-0122…md:377`). For mail, the choices are: the same DMARC-passed domain as the ask; any DMARC-passed mail that the judge cites; or no closure at all, only the attributed statement of question 3. The receipt of this incident fails the first choice.
3. **Is "answered by later evidence" a fourth verdict, or `closed` with a weaker cause?** It decides whether the briefing drops the item or states both facts.
4. **Do the deadline and the default outcome belong to the pointer?** They are the source's words about one mail, so they fit the pointer. They could also be mail facts (`CONTEXT.md`, Mail facts) that triage and the briefing both read.
5. **Does the judge run at triage time, at gather time, or both?** At triage time it sees one mail and the open asks. At gather time it sees the window. ADR-0122 says "for each loop in the set with a new fact or a new pointer" (`ADR-0122…md:363`), which fits gather time.
6. **Does slice 3 wait for the harness (step 3), or does it come first as a step of the current gather?** ADR-0122 amendment 2026-12-04 says that no briefing-only tool comes before the harness (`ADR-0122…md:379`). A judge step in `verifyLoops` is not a briefing tool, but the owner must confirm that reading.
7. **May the user's word close an ask, and where does the user say it?** ADR-0120 decision 5.4 lets a done todo close the work item only. No todo has been created since September, so the user has no surface to say "I did this". The Prisma case needs one.
8. **What bounds the set when loudness no longer does?** ADR-0120 bounded the set to bound the live reads. With mail evidence the cost is one model call for each ask with new evidence. A cap and its order need a decision.
9. **Does the todo lane return before this work or after it?** `docs/plans/triage-theory-v1.md:216-224` (slice 7) moves the link write and `close-loop-todos` to a follow-up workflow. That slice and this work touch the same seam.

### Round 1 answers (2026-12-09, chat)

1. **Closure permission is not a policy the owner picks.** He redirected the
   question to the join: "there needs to be a way of joining different tasks
   together if they're actually pointing towards the same issue, and also they
   have to be legit." The attribution mechanism, with legitimacy gates, is the
   primitive. Researched in
   [2026-12-09-ask-evidence-join.md](2026-12-09-ask-evidence-join.md).
2. **A close date is assigned by the model at open.** Nothing drops before its
   close date, unless a standing instruction says otherwise. If an ask resolves
   without proof and the user says in chat "stop reminding me about this",
   Alfred marks it complete and stores everything: that it closed because the
   user said so, citable in a later chat answer. He framed the target
   experience as "completely intuitively like a personal assistant experience".
3. **Deadline and default outcome live on the pointer.** Accepted as
   recommended.
4. **The cost question becomes a routing question.** "How do you adjudicate new
   evidence based on events that happened to the right tasks or the right open
   loops, because there will be a lot of events that are ingested every day."
   The bound is a consequence of correct routing, not a cap that is picked
   first. Also part of the join research.

## 9. What I did not verify

- I read ADR-0120 and ADR-0122 in full. For ADR-0048, ADR-0083, ADR-0103, and ADR-0117 I read the decision heads and the cited lines only.
- In `connections/object-state/` I read the exported surface (`reconcile.ts:107`, `:141`; `identity-containment.ts:84`, `:112`, `:237`). I did not read the reducers or the store.
- I did not trace why the four runs of 2026-11-27 to 2026-11-30 had things and recorded no `closed_loops` entry.
- The week of 2026-11-02 is where GitHub mail stops getting `action_needed`. I did not find the commit that caused it. The triage commits of 2026-10-29 to 2026-10-31 (standing-instruction floor, `a6ff48bd4`) are candidates only.
- I did not count Linear and GitHub duplicates in production briefings. I saw only that Linear mails restate GitHub events.
- I did not check whether any stored mail carries schema.org Invoice markup.
- The count "about 45 loud threads since 2026-11-16" comes from `email_triage`, which has one row for each thread with its latest label. It is an estimate of the messages.
- Three cases do not separate the composer model from the window shape as the cause of the 2026-12-09 failure.
- The Linear page was read as extracted text. The quoted phrases are from that text.

## 10. Owner corrections (2026-12-09, chat)

Two rules from the owner, recorded in the session of this date. They amend this
research and the open questions of section 8.

1. **The structural sort of question 1 is wrong.** Whether an ask has a vendor
   key, and therefore whether the store calls it a loop or a matter, is a
   content outcome, not a structural class. A family mail without a receipt is
   an ask that has no evidence yet, not a lesser kind of ask. **The unit is the
   ask.** Evidence attaches to it as it arrives; whether it is stored as a loop
   row or a memory matter is a storage detail code decides from one test (is
   there a verifiable object behind it). Nothing user-facing shows the
   distinction.
2. **Acknowledgements are central, everywhere Alfred speaks.** The briefing,
   the chat harness, the workflows — every communicative output carries what
   Alfred could not verify. The GDACS line and the provenance "state: stale"
   entries are the existing pattern; they become a first-class output, not a
   per-case habit.

The owner also rejected the two extreme shapes for the closing algorithm: a
global dump across all integrations, and a blind search for evidence (any
receipt for a payment ask would also catch failed attempts). The settled shape
is instead:

- Asks open by default and hold an append-only evidence ledger.
- Each run attributes a **bounded evidence window** (the mail that arrived,
  provider events of connected integrations, the reads Alfred already does, the
  user's word) to the open asks. No global search; no dump.
- The verdict step closes with cites, or acknowledges: state both facts and why
  they did not join. Ambiguity never closes (the `payment-reconciler.ts`
  precedent). A failed attempt is evidence on the ledger, not a dead end.
- One module owns the ask ledger and its tick; the briefing gather, the chat
  harness, and the workflows engine read it. The three judgment sites
  (briefing-time loop set, nightly memory pass, composer discretion) collapse
  into that one owner with three readers.

Consequence for section 8: question 1 dissolves. Questions 2, 3, 4, and 8
become rules of the verdict step, settled once for all asks. Questions 5, 6, 7,
and 9 remain owner decisions. The theory pass that settles them should cover
the ask lifecycle and the memory capture together (the multi-source user model
plan, `docs/plans/multi-source-user-model-v1.md`, is the inference half of the
same seam), so the seam is not built twice.
