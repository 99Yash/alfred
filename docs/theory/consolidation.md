# Consolidation: evidence-bounded continuity for matters, places, and durable claims

**Status: Draft, awaiting owner review (2026-11-30).** This page extends [journal.md](./journal.md) and [memory.md](./memory.md). It does not replace their settled rules. Nothing on this page is build authorization until the owner approves it.

Read first: [journal.md](./journal.md) §3–§6, [memory.md](./memory.md) §3–§6 and §9, [evidence-map.md](./evidence-map.md), and the principles in [README.md](./README.md#2-the-principles). The research and source citations are in [consolidation and proactive assistance](../research/2026-11-29-proactive-personal-assistant-consolidation.md).

---

## 1. The job

**Alfred keeps an evidence-linked view of the matters and unanswered questions that have a real consumer. It joins new evidence to them, revises their working interpretations, and then chooses silence, a bounded remark, or a proposal.** A consumer is a live user request, an active matter, an asked lookout, a confirmed claim that needs reconciliation, or a workflow.

The goal is useful continuity, not a complete dossier. A direct chat question still uses the normal demand-time gather. Offline consolidation is for work that can wait.

The opening production example is abstracted here: two rides to a hospital and a pharmacy order arrived on the same day. Triage correctly labeled each item `receipt` for attention. No later reader joined their content. The example shows a missing correlation pass, not a triage-label fault and not proof of a diagnosis.

**Worst errors, in order:**

1. An unsupported interpretation becomes durable, drives an action, or lowers a security label.
2. Alfred states a candidate link as fact, especially a health, identity, or security claim.
3. Alfred misses a matter that the user asked it to watch.
4. Alfred treats an episode as a durable change, or treats incomplete evidence as proof of closure.
5. Alfred spends attention, money, or private data without a useful result.

## 2. Owner direction and the boundary of this draft

Owner direction from 2026-11-29 and 2026-11-30:

- **Routine evidence work needs no permission prompt.** Alfred may gather, join, and research without asking for permission each time. The operational boundary is ordinary reads and reversible internal records. ADR-0130's secret, unclassified, and high-risk read gates remain unless the owner explicitly amends them. A background pass records and skips a blocked read.
- **Hold the leading interpretation and material alternatives.** A matter may prefer the most probable reading without blocking on a question. An unconfirmed reading can guide further safe research. It cannot support a factual assertion in a draft, close a loop, or lower a security label.
- **Horizons are model judgments.** Evidence and general knowledge can shape an expected course. General knowledge is a heuristic, never proof of a condition, return, resolution, or closure.
- **Conversational follow-up is wanted.** A relevant question inside chat can be content. Briefing and next-chat remarks still default to silence. Push remains limited to asks, results, and confirmations under [core-agent.md §4](./core-agent.md#4-the-push); this page creates no journal-remark push surface.
- **History stays queryable.** A new value supersedes; it does not erase the old value. Explicit rejection, correction, and forgetting remain user controls, not exceptions silently swallowed by this rule.
- **Recurring evidence should be noticed.** Repeated flights, stays, or other episodes can reveal a pattern. Recurrence is not preference, intention, or relocation.
- **Use the connected evidence first.** Multiple inboxes can arrive later. Their absence is a coverage fact, not a reason to invent a missing observation or to block this design.

This draft adds the alignment that the earlier design missed: consumer-led gaps, temporal place episodes, review-before-memory, code-backed coverage, and a shared attention budget.

## 3. Existing primitives and cadence

No new store or schedule follows from this page.

| Stage | Existing home | Scope |
| --- | --- | --- |
| **Capture** | Mail and chat capture | Read new items and write the claims, links, and entries that their own evidence supports. The 20-document daily pick is a coverage defect to fix. It is not the only reason an address claim is blocked. |
| **Correlate** | The journal pre-briefing pass, twice daily | Join new items to open matters and lookouts. The first scope is journal-only: no network and no durable claim write. |
| **Consolidate** | The daily memory check job | Re-read accumulated evidence for existing claims and, if approved, open matters. Its read-only, no-network, never-creates-a-claim rules do not expand by implication. |
| **Act** | Briefing, next chat, and approvals | Carry a bounded remark or proposal. A run may also end in silence. Future push carries only asks, results, and confirmations under core-agent.md §4. |

Live research needs a separately declared host surface, privacy rule, and budget. The check job's `max(3, 15%)` cap applies to `correct`, `merge`, and `retire` verdicts on existing claims. It is not automatically a cap for new matters, gaps, research, or proposals.

Alfred's own labels, briefings, journal notes, and earlier gaps are never independent evidence. They can guide a read. A new judgment must cite the raw record.

## 4. Matters change; they do not automatically become claims

A journal matter is prose with source links, an optional lookout, and a working interpretation with material alternatives. Its expected shape is model-judged. Its possible read-side states are:

| State | Meaning |
| --- | --- |
| **Open** | The matter is live, with a lookout when one fits |
| **Persistent or recurring** | Evidence outlives the expected shape, or distinct episodes repeat |
| **Dormant for attention** | The expected window or lookout life has ended. The entry remains for recall, but Alfred makes no factual closure claim |
| **Resolved** | Positive evidence or the user's word establishes the outcome |

A durable claim is **not** the next stage of a matter. A claim needs a consumer, a supported statement type, raw evidence, and the correct authority. The journal entry itself is never that evidence.

### Health and other sensitive episodes

Health-related logistics can form a journal matter. Proximity is one feature among source identity, recipient, account, repetition, later corroboration, and alternatives. It does not establish the patient, diagnosis, dosage, adherence, doctor's advice, or chronicity. Public research can establish a medicine's general documented purpose when the research surface exists. It cannot personalize that purpose to the user.

Incidental sensitive correlations stay out of briefings initially. A user-requested appointment summary or a relevant chat follow-up can use them with the journal's uncertainty wording. Durable health claims follow review-before-memory (section 7) or remain unwritten.

## 5. Places and recurring episodes

Location is not one moving `current address` field. Alfred keeps these meanings separate:

| Evidence or hypothesis | Permitted meaning |
| --- | --- |
| Home or base | A durable claim only with user confirmation, validity, and history |
| A user-controlled biography | Dated self-description and corroboration, not proof of a current street address |
| Work, study, gym, a partner's home, or another regular place | A separate place hypothesis; frequency alone does not make it home |
| Flight or hotel booking | A reservation and expected travel episode, not proof of travel, stay, or return |
| Ride pickup or destination | One endpoint at one time, not residence or current location |
| Contact, recipient, gift, or shared-household address | An address with unresolved subject attribution |
| Provider saved-place label | Source evidence that the label existed when read, not proof of current residence |
| One-time GPS fix | Device coordinates at one instant, not home and not durable memory |
| Old home or stay | Historical context, not a contradiction to a newer claim |

**Episodes come before claims.** A travel matter can hold bookings, rides, meals, and sign-ins during its expected window. Those items do not contradict a confirmed home city. A booking-free cluster of rides elsewhere has several explanations and cannot start a relocation. Even a booking proves the reservation, not the person's presence.

**Recurring travel is a read-time pattern candidate.** Alfred can compare distinct episodes by destination, dates, and source coverage. Several receipts from one trip are not independent trips. A pattern such as “Bangalore recurs as a destination” can improve travel preparation and later correlation. It does not establish preference, a second home, or the next trip. The pattern-cache decision in [evidence-map.md §9](./evidence-map.md#9-not-settled) stays open; this read does not silently create a durable habit profile.

Evidence states are more honest than a universal confidence score: **candidate, corroborated candidate, conflicted, user-confirmed, or unknown**. Independent sources must have independent authority. These states can order research. They cannot confirm or close anything. A later numeric score may rank candidates only after calibration against owner labels.

There are two kinds of closure:

- **Attention closure:** the expected travel window ends, so travel preparation and remarks stop.
- **World-state closure:** positive evidence or the user's word establishes return, cancellation, or relocation.

A passed date, no new receipts, or a return booking proves none of the second kind.

## 6. Cross-integration evidence and consumer-led gaps

Evidence from a company product has the same limits as every other source:

- A public product or company page proves what the page says about that product or company, not the user's relationship to it.
- A login or security mail in a connected inbox establishes the received notice, the account it names, and the event it states. It does not establish provider authenticity or account attribution without further evidence. It does not by itself prove employment, that the user logged in, or that the user works at the company.
- Sent mail, explicit user statements, provider-owned state, and verified organization evidence can support a stronger work interpretation. A name or domain match alone does not join two things.
- An unconnected company inbox is a named coverage gap. Alfred must not infer its contents or treat its silence as absence.

A **gap** is a failed or anticipated consumer need, not an empty profile field. It can come from a failed resolution, an active matter, an asked lookout, a contradiction, or a workflow's missing context. It is operational work metadata, never a fact about the user and never evidence by itself.

The gap dig is the successor to [ADR-0111 D4–D6](../decisions/ADR-0111-structured-workspace-memory-claims-sweep-curiosity.md#d4--a-reconciliation-sweep-writes-candidate-observations), not a wholly new mode. The old confidence × significance ordering, demand-time curiosity entry, live-provider-first order, dollar budget, and backfill envelope are prior art, not current law. The old category exclusions must not return: quiet receipts and FYI items are exactly where this work finds value.

Each gap has three outcomes:

1. **Answered.** A supported answer or proposal exists.
2. **Exhausted on this evidenced reach.** Alfred searched a named, completed reach and found nothing. This is not a claim that no answer exists. New evidence, reach, or consumer need can reopen it.
3. **Blocked.** A source is missing, stale, capped, truncated, or unreadable. Nothing closes.

The durable home for the question, attempted reach, and reopen state can reuse run or resolution records. It remains an open representation decision, not a reason for another profile table.

**Contradictions are temporal events.** Evidence dated before a user-asserted claim is history, not conflict. Recent evidence that conflicts with a confirmed claim does not supersede it silently. Alfred holds both readings with their evidence and opens a visible review. This is a proposed amendment to [memory.md §6](./memory.md#6-the-check-job), which currently also permits supersession followed by notification and revert. The settled rule remains until the owner approves this amendment.

## 7. Review-before-memory for sensitive cross-record inferences

The address example is not merely a capture-coverage problem. There is no `home_address` claim key today. Unknown document-derived keys are rejected. Existing identity and location keys are Tier-B on the per-document path and require user-authored evidence (`packages/assistant/src/knowledge/fact-policy.ts`). Third-party receipts do not meet that rule.

The theory must separate:

1. **Authorship:** who wrote the evidence.
2. **Subject attribution:** whom the statement is about.
3. **Confirmation:** whether the user approved this exact statement and version.

A third-party receipt can contribute to attribution without satisfying per-document authorship. Relaxing that gate would reopen the old contact-location pollution. A `proposed` row is not a harmless alternative because readers already expose unconfirmed claims as weak evidence.

For addresses, durable health claims, household relationships, and similar cross-record identity inferences, this draft proposes **review-before-memory**:

1. Keep the leading interpretation, alternatives, sources, and coverage in an internal journal or run note.
2. Use [ADR-0132](../decisions/ADR-0132-a-follow-up-is-a-proposal-that-carries-its-action.md) to propose one exact claim creation or supersession, with reason and raw sources.
3. Write no claim row on proposal, rejection, or lapse. Approval executes the exact action with user authority and `tool_approval` evidence.
4. Keep low-value interpretations journal-only and generate no card.

This path needs a curated claim action; the existing memory-page create and edit functions are not generic tool actions. The action must verify the approved staging row and exact input, preserve unknown validity, and reject stale-row supersession. It also needs durable rejection binding, no re-proposal after lapse without material new evidence, one open proposal per claim subject, stale-card invalidation, and attention batching.

Current `rejected_inferences` blocks an exact key/value signature. Rejecting a semantic matter join or reworded inference is separate theory. Until these controls exist, ship **journal-only correlation**, not a weaker memory write.

## 8. Ownership and attention

| Question | Owner |
| --- | --- |
| Whether a matter or gap has a useful consumer | Model, with asked matters first |
| The leading interpretation, alternatives, expected shape, and recurrence judgment | Model |
| Which stores and queries are relevant, and whether their results are semantically sufficient | Model |
| Public research credibility and whether its query can be minimized safely | Model |
| Source links, evidence ownership, happened and received times, and the host-call ledger | Code |
| Declared reach, available window, matched and read rows, completed pages, caps, truncation, and errors | Code |
| Mechanical coverage before a negative can affect behavior | Code |
| Alfred's own outputs never become independent evidence | Code |
| Read surfaces, budgets, destinations, and versioning | Code |
| No unconfirmed interpretation closes a loop, lowers a security label, or drives an action | Code |
| Durable identity or sensitive claims, corrections, rejections, forgetting, and consequential actions | User |

The attention budget spans briefing and next-chat remarks, approvals, and any future push of asks, results, or confirmations. It creates no journal-remark push surface. Independent per-surface caps would let one matter interrupt the user several times. Asked lookouts come first. Live-chat questions that answer the user's turn remain distinct from unprompted interruptions; their exact accounting stays open with ADR-0132.

## 9. Location-specific chat is a separate, small surface

Google Maps already owns place search, directions, navigation, opening hours, and live place details. Alfred does not need a Maps product for consolidation.

For a user-initiated question such as “find a pharmacy near me” or “directions to my hotel”, the first path can use [Google Maps URLs](https://developers.google.com/maps/documentation/urls/quick-reference):

- A category-only search lets Google Maps search near the device location.
- A directions link can omit the origin, letting Google Maps use the device location when available.
- A place-specific answer uses the place the user named or selected and states that basis.

Thus this path needs no GPS read, Google API key, or raw coordinates in Alfred's model calls, chat history, or memory. Browser geolocation is a later option only when Alfred itself must compute with coordinates. It would be one-shot, user-initiated, excluded from home inference, and never a background tracker.

Structured Maps APIs enter only when Alfred must reason over results that a Maps link cannot provide. Their billing, quota, and privacy costs are a separate decision, not a dependency of consolidation.

## 10. How we know that it works

The gate is owner-labelled replay with positive, negative, and counterfactual cases. Public cases stay synthetic or redacted. The durable home for raw personal eval cases remains undecided.

- **The A56 case:** order, delivery, setup, and sign-in echoes join correctly. An unrelated sign-in does not. A “no” answer triggers the security response. No label changes.
- **The hospital correlation case:** an internal candidate join is allowed; diagnosis, patient attribution, and durable health promotion are not. Same-time unrelated items and items for another person stay separate.
- **The address inference case:** the pass produces an owner-acceptable candidate or abstains. It does not “fill the address” as a required result. Contacts, hotels, workplaces, gifts, one-off destinations, and old homes are negative controls.
- **Travel:** a confirmed home city survives a short trip and its rides. A booking-free out-of-city cluster does not start relocation. Repeated episodes can form a destination pattern without becoming preference or home.
- **Company evidence:** a product login notice does not become employment or a user act. An unconnected inbox produces an explicit coverage gap.
- **Closure:** passed dates can produce attention closure; blind reaches produce no closure. Positive evidence is required for world-state closure.
- **Maps links:** category searches contain no GPS, directions omit origin, and ambiguous place bases use the user's explicit choice.

Measure retrieval recall separately from final-link precision, abstention, proposal quality, and wording. Track false joins, missed asked lookouts, unsupported durable writes, security-label changes, unnecessary questions, proposal rejection and recurrence, and cost per accepted useful output. Unsupported durable writes and security downgrades must remain zero.

## 11. Theory state, code state, and order

| Part | Theory | Code | Gap |
| --- | --- | --- | --- |
| Ordinary-read autonomy and reversible internal work | Owner direction; ADR-0130 boundary must stay explicit | Partly built | Background passes must skip and record blocked reads |
| Journal-only correlation and recurring episode joins | Draft | Not built | Journal entries and the pre-briefing pass do not exist |
| Consumer-led gaps and coverage outcomes | Draft | Not built | Representation, queue, research surface, and budgets are open |
| Review-before-memory | Draft | Not built | Needs ADR-0132's action path, a curated claim action, and recurrence controls |
| Temporal places and recurring destination patterns | Draft; pattern cache remains open | Not built | Needs owner-labelled replay |
| Maps URLs for user-initiated location questions | Proposed separate surface | Not built | No GPS or Maps API dependency |
| Capture coverage | Settled | Not built | The extraction pick must reach the whole day |
| Claim versions and rejection records | Settled | Built | Semantic link rejection remains open |

Order of work:

1. Fix capture coverage and redact sensitive production values from public theory.
2. Build journal entries and prove the A56 vertical with security-negative controls.
3. Prove transaction follow-through, such as refund initiation to positive credit evidence.
4. Replay health, travel, recurring-destination, company-evidence, and closure cases before adding daily consolidation.
5. Add review-before-memory only after its claim action and recurrence controls exist. Start with the address case or remain journal-only.
6. Add Maps URLs independently for explicit user questions when that surface earns a slice. Multiple inboxes and structured Maps APIs remain later decisions.

Open owner decisions are the gap representation and budgets, live-research surface, claim action and ontology, contradiction handling, shared attention accounting, sensitive-claim confirmation surface, personal eval storage, and remediation of sensitive values already present in public PR history.
