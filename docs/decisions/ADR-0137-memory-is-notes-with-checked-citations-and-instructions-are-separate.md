---
status: accepted
supersedes: ADR-0123
---
# ADR-0137 — Memory is Notes with checked citations, and Instructions are separate

**Status.** Accepted; partly built (the order of work is in [memory.md §13](../theory/memory.md#13-order-of-work)). Owner decision, 2026-12-03 (grill). The full theory is [docs/theory/memory.md](../theory/memory.md).

Supersedes: [ADR-0123](./ADR-0123-a-claim-row-is-the-authority-and-cites-its-evidence.md) (a claim row is the authority). Closes the theory pages `journal.md` (settled 2026-11-12), and the drafts `resolution.md`, `consolidation.md`, and `stores.md`. memory.md keeps each of their owner decisions that still holds. Uses: [ADR-0127](./ADR-0127-the-people-store-is-mail-history-read-from-the-activity-record.md) (the people store and the deletes of the old graphs), [ADR-0124](./ADR-0124-code-mode-is-the-chat-read-path.md) (Code Mode reads), [ADR-0132](./ADR-0132-a-follow-up-is-a-proposal-that-carries-its-action.md) (proposals), and [ADR-0130](./ADR-0130-chat-reads-ask-only-for-secrets-with-one-size-rule-and-discovery-in-the-sandbox.md) amendment of 2026-11-23 (the save path of an instruction).

## Why

- **The claim rows gave many small items that nobody reviewed.** On 2026-12-03, `user_facts` had 208 rows. 162 were unreviewed proposals from the extraction run, and 159 of them were `relationship:*` rows. No user confirmed a claim after 2026-11-15.
- **The theory had too many words.** Seven theory pages named about 61 nouns for memory: claims, name links, journal entries, lookouts, hypotheses, gaps, and more. Code built about 8 of them.
- **Two kinds with opposite authority shared one table.** Standing instructions live in `user_facts`. So `read_user_context` returns them mixed with claims, and the "forget" path of the memory page skips `forgetStandingInstruction`.
- **The design must work for any user.** Another user can own a different repository called `alfred`. No rule can name the owner's data.

## Decisions

1. **The unit of memory is a Note.** A Note is a prose page about one subject: the user, a thing, or a matter. A matter can be short term or long term. Each statement cites items in the record or the state. Each edit makes a new version, and Alfred never erases the history.
2. **A citation to chat points to one user message in its thread.** The check reads the full thread around it, not one quoted line. Code checks that the item exists, belongs to the user, is a user message for "the user said it", and is older than the version. A model judges whether the thread supports the statement. A deleted thread stays citable, because a delete is a soft delete.
3. **A Note never copies a fact that a source owns.** The GitHub login comes from the integration. The Note links to the thing by its key. A Note exists only when Alfred has something to say that no source owns.
4. **Instructions are a separate kind, in their own table.** An Instruction is the user's rule, in the user's words. Alfred never infers it, never rewrites it, and never asks for a confirmation of it. `user_preferences` stays as settings, outside memory.
5. **The default context is small and ranked.** The user Note goes in the cached prompt. A ranked list of Notes, capped by tokens, goes in one time at the first message of a thread. The first formula reads asked and open matters, the last use, the count of uses in 30 days, and the last update. A Note in the default list does not count as used from that alone. Code Mode search covers all Notes. State (todos, loops, activity) stays a Code Mode read.
6. **Two writers only, and neither one blocks a reply.** These are the writers that conclude from evidence. The memory page writes the acts of the user (amendment 2026-12-30).
   - **The thread worker** runs after a thread is quiet for a short time. It reads the full thread, on Claude Haiku 5.5, with no separate classifier. The chat call gets no write tool and no memory-write rules.
   - **The nightly pass** runs one time each day over the day's record from every integration, on GPT-6.2 Sol at `high`. The owner chose Sol after a research comparison with GLM 5.4 and Claude Opus 5.5, and chose not to pay for a three-model eval. Code boundaries hold Sol's omission risk.
7. **The briefing can carry a P.S. to confirm memory.** It holds at most 1 or 2 statements that Alfred concluded, each with its source. Silence is not confirmation.
8. **The deletes.** The extraction cron and `memory_extraction_status`, the old chat memory capture, `user_facts`, `memory_chunks`, `rejected_inferences`, and the demo `notes` table and `/notes` page go. The ADR-0127 deletes stay as decided.
9. **The old data.** Standing instructions move to `instructions` with no change. Rows that the user said or confirmed become the first Notes. The unreviewed proposals go. The old tables go last, when nothing reads them.
10. **The words.** Record, State, Note, Instruction, and Matter. "Claim", "name link", and "journal entry" go.

## Alternatives

- **(a) Keep claim rows and name links, and drop only the journal and hypothesis kinds.** Rejected. The prod data shows that one row for each statement gives noise that nobody reviews. A model reads a page whole, and a user can read it in one view.
- **(b) A full index of all Notes in every call.** Rejected by the owner. It grows with the Notes and does not scale.
- **(c) A gather step with a model call before each turn.** Rejected. It adds latency to every turn.
- **(d) A write tool in the chat call, or a fast classifier on each turn.** Rejected. A tool adds fixed tokens to every call. A classifier sees only part of the thread, and a Note needs the full thread.
- **(e) Capture at each source, as the extraction cron and mail capture do.** Rejected. A link needs both pieces in front of one model. One pass over the full day sees a chat and a mail together.
- **(f) The word "page" or "memory file".** Rejected. "Page" conflicts with web page snapshots, the memory page, and artifacts. "File" conflicts with chat uploads.

## Consequences

- **A fact from a mail this morning is not in a Note until the nightly pass.** During the day, the model finds it with a Code Mode read of the record.
- **Code must parse a Note to find its statements and citations.** A free-form page with no structure is not allowed, because code could not check it.
- **A confirmation binds to one statement in one version,** not to a row.
- **`harness.md` changes its references.** A background run does not write a Note. Its gather reads Notes, not claims.
- **The prose rule "a Note never copies a source fact" has no code check.** The writer judges it, and the weekly review samples it.

## Verification owed

- The cited-write eval grades the thread worker before it ships.
- The nightly pass on Sol runs the same eval, with cases for omission, and the back-test on the owner's history, before it ships. The boundaries are in memory.md section 5.2 and the [boundaries note](../research/2026-12-03-nightly-pass-sol-boundaries.md). The smallest useful eval costs about $3 to $6. A probe reached Sol through the gateway on 2026-12-03.
- The A56 trail is a security fixture: no remark makes a sign-in look safe.

## Amendment 2026-12-06: a statement keeps one id across the versions of its Note

Owner decision, 2026-12-06. The Consequences above say that a confirmation binds to one statement in one version. They do not say how a reader finds the same statement in the next version. The change cap, idle retirement, the confirmed mark, a reply to an older briefing, and the omission boundary of the nightly pass each need that link.

- Code makes an id for a statement at its first write. The id holds across versions.
- A writer gives a disposition for each statement of the version that it read: kept, reworded, superseded, retired, or rejected. Code refuses a version that drops an id with no disposition.
- A rewording keeps the id and the mark. A changed value is a new statement with a new id that supersedes the old one. A confirmation never moves to a new value. Code refuses a changed number or date under the same id of a statement that the user said or confirmed.
- The Note stays the unit of storage, one row for each version. The statements are structured parts of the version. Claim rows do not come back (alternative (a) stays rejected).

Rejected: the position of a statement in its version, and a hash of its text. Detail and an example: [memory.md §3.2](../theory/memory.md#32-the-parts-of-a-note).

## Amendment 2026-12-06: one vocabulary of references, with a typed subset for each use

Agent decision under principle 6. The owner accepted it on 2026-12-06. Code has four reference shapes today: `claimEvidenceSchema`, `attributionAuthorityRefSchema` (ADR-0115), `contextObjectRefSchema` (ADR-0101), and free strings on a briefing section. ADR-0132 and the amendment above add two more uses.

- One vocabulary of item kinds lives in `@alfred/contracts`. Each kind has one name, one id shape, and one parser.
- Evidence, authority, a thing, a card source, and a shown item are typed subsets of it.
- The evidence subset has no kind for a Note statement or an Alfred output. So the compiler keeps decision 3's rule that a Note is never evidence.
- A shown item (a briefing item or a remark) stores its typed references, for the owner's audit and for reply binding. The composer writes the words. It follows the user's Instructions about wording.

Rejected: one flat union for every use. Evidence, a shown item, and an authority allow different kinds. Detail: [memory.md §4.1](../theory/memory.md#41-what-a-statement-cites).

## Amendment 2026-12-06: a remark is the one record of what Alfred told the user

Owner decision, 2026-12-06. The daily cap of remarks, the wait for the next pass, the notice of a superseded statement, and reply binding each need one record of what Alfred showed. The briefing row records this for mail only (`surfacedDocumentIds`).

- A remark is that record. It holds its kind, its shown-item references, and a status: pending, shown, delivered, answered, or lapsed.
- A remark never acts. A P.S. ask and a supersede notice point to an ADR-0132 proposal that holds the action (confirm, or revert).
- Delivered comes only from the send result of the surface. A sent and accepted briefing mail counts; opens are not tracked. A suppressed or failed send leaves the remark pending.
- A delivered remark with no answer does not come back, unless material new evidence arrives.
- Ordinary briefing content gets no remark. Its typed references stay on the section.

Rejected: references only on the briefing and on chat messages, and remarks in `action_stagings`. Detail: [memory.md §7](../theory/memory.md#7-speak-remarks-and-the-ps).

## Amendment 2026-12-30: the memory page writes the acts of the user, and "forget" is not "not true"

Owner decisions, 2026-12-30. Decision 6 names two writers and does not say how an act of the user on the memory page reaches a Note. No decision above gives the meaning of "forget".

- The memory page is a permanent direct writer for the acts of the user. Decision 6 limits only the writers that conclude from evidence.
- The memory page moves to Notes before the thread worker. The sync from `user_facts` (owner, 2026-12-29) ends at that move.
- "Forget" stops all use of a value, and it does not say that the value is false. The statement retires, and the version keeps its words.
- "Not true" is a separate act: a rejection.

Detail: [memory.md §5](../theory/memory.md#5-the-writers) for the page and the sync, and [memory.md §4.2](../theory/memory.md#42-guarantees-on-a-change) for the two acts. The open parts of "forget" are in [memory.md §12](../theory/memory.md#12-not-settled).

## Amendment 2026-12-30: a run gets the front of the user Note

Owner decision, 2026-12-30. Decision 5 puts the user Note in the cached prompt and gives it no limit.

- A version keeps every statement. The prompt gets the front: the statements that fit in a fixed size, and one line that counts the statements that are not shown.
- A statement that the user said can leave the front with no notice. The recommendation that the owner accepted gave this reason: "with the full Note visible on the memory page". That page does not read Notes yet. It does so after the move in [memory.md §13](../theory/memory.md#13-order-of-work), step 4.
- The user can pin a statement to the front. The pin comes with the move of the memory page.

Detail: [memory.md §6.1](../theory/memory.md#61-the-default-context).

## Amendment 2027-01-01: the memory page is on Notes, and a value with a name lives in Settings

Owner decision, 2027-01-01. Decision 3 makes a statement plain words with no key. Code still looked up the city, the country, and the Background text by key in `user_facts`, which goes away (decision 9).

- A value about the user that code looks up by its name lives in Settings. No Note copies it. The place has the key `location`, and the Background text has the key `background`.
- The employer, the job title, and the work summary are a part of the bio, and not values with a name. They stay words. `read_user_context` has no field for them: the model reads the Background text and `facts`.
- The memory page reads Notes. Each act of the user on a statement writes the next version at once. The sync from `user_facts` stays only for the confirm and the reject of a proposal.
- The pins are a nullable column of `notes`, and not a field of a statement (agent decision under principle 6).

Rejected: a key on a statement. It brings back the fixed fields that decision 3 removes, and each reader by key then needs a rule for a statement that the user edited.

Detail: [memory.md §3.3](../theory/memory.md#33-the-rules), rule 10, and [memory.md §5](../theory/memory.md#5-the-writers).

## Amendment 2027-01-01: no asked watch, and the thread worker stops

Owner decision, 2027-01-01. The theory let the user ask Alfred to watch a matter, and that watch was the first slice of the thread worker of decision 6.

- Alfred stores no watch from a request such as "keep an eye on this". The words can mean anything, and the briefing already tells the user what is important.
- The user asks a question, for example "did my refund come?", and chat checks the sources in that turn.
- The thread worker stops, because it has no first slice. The nightly pass stays the next writer.

Rejected: the asked watch with a lookout that matches new items. It needs a stored promise, a match over each source, and a question before it ends. A question from the user gives the same answer with the reads that exist.

Residual risk: Alfred does not tell the user when the awaited item comes, unless the briefing judges it important.

Detail: [memory.md §13](../theory/memory.md#13-order-of-work).
