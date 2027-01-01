# Memory: Notes with checked citations, and Instructions

This page is the settled theory of long-term memory. It says what memory must do, what counts as an error, and the shape of each part. It gives the theory state and the code state of each part.

**Status.** Settled by the owner in a grill on 2026-12-03. [ADR-0137](../decisions/ADR-0137-memory-is-notes-with-checked-citations-and-instructions-are-separate.md) records the decision. It replaces the claim-row theory of 2026-11-11 ([ADR-0123](../decisions/ADR-0123-a-claim-row-is-the-authority-and-cites-its-evidence.md)). This page also takes in:

- the settled theory of the journal ([journal.md](./journal.md), closed),
- each owner decision that still holds from the drafts [resolution.md](./resolution.md), [consolidation.md](./consolidation.md), and [stores.md](./stores.md) (all closed).

Each decision from an older page keeps its date. A line with no date is a decision of 2026-12-03.

Last verified: 2026-12-03 at `07a5cbcc2`.

Read first: [context-graph.md](./context-graph.md) (thing, identity, link, state), the principles in [README.md](./README.md#2-the-principles), [evidence-map.md](./evidence-map.md) (what each store answers), and [harness.md](./harness.md) (what every run sees).

---

## 1. The job

**When the user names a thing, Alfred finds what the user means before it acts.** The thing can be a repository, a person, a project, a company, a decision, or a past talk. The rule is the same for each kind. No shortcut applies to one kind only, because the thing can belong to someone else or live in a different place.

**Alfred remembers what the user talked about and what happened around the user, and it sees when a later event is related.** Then it says so, in a short remark or a question.

**The examples.**

- **"alfred's issues" (2026-11-08, prod run `run_s7yi1ymxakcj`).** The first step was a document search to learn which repository "alfred" is. Alfred already held the GitHub login of the user and 94 PR rows for `99Yash/alfred`. Nothing could resolve the name.
- **The MacBook (Muse, 2026-11-02, another product).** The user asks the agent to compare a MacBook Air and a Mac mini. Days later, Apple says that iCloud signed in on a MacBook Air, and Wise says that a card was added to Apple Pay on it. The agent asks: "Was that you? If it was, it looks like you chose the Air."
- **The fashion college.** The user asks for the top fashion technology colleges and gives no reason. Months later, a mail says that a family member got a place at NIFT. Alfred asks: "Was the college search in November for this?"
- **The Galaxy A56 (2026-11-12 and 13, the owner's mailbox).** An order confirmation arrived on the 8th. On the 13th, setup prompts and a delivery notice sat quiet while five sign-in echoes went urgent. One remark would have carried it: "Your A56 was delivered this morning; the sign-ins look like setup. Was that you?"

**A link exists only when both pieces are in front of one mind.** At the time of the chat, nothing says "this is for a family member". The later mail shares no name with the chat. So no structure that code extracts at write time can make the link. The model makes it when it reads both pieces.

**The worst errors**, in order:

1. Alfred acts on the wrong thing and does not say so.
2. Alfred states a wrong link as a fact. The worst form makes a security notice look safe.
3. Alfred keeps a wrong statement, and every later run uses it.
4. Alfred invents a past talk that did not occur.
5. Alfred overturns what the user said, with no notice.
6. Alfred misses a matter that the user asked it to watch. This is a broken promise.
7. Alfred speaks too often, and its remarks become noise.
8. Alfred searches for a thing that it already knows.
9. Alfred misses a link that it would have found alone. This is the cheapest error.

**Why the theory changed on 2026-12-03.** The claim-row model gave many small items that nobody reviewed. Prod on 2026-12-03:

- `user_facts` had 208 rows. 162 were unreviewed proposals from the extraction run. 159 were `relationship:*` rows, and 74 were about the owner's own address.
- No user confirmed a claim after 2026-11-15.
- The theory pages of memory named about 61 nouns. Code built about 8 of them.

## 2. The words

Memory uses five words. Each word names one layer. A reader finds each kind of data in one layer, with one meaning.

| Word | What it holds | Who writes it | Examples |
| --- | --- | --- | --- |
| **Record** | What came in, as it came. One copy. | Ingest, chat | Mail (`documents.raw`), chat threads and messages, webhook deliveries, stored page snapshots |
| **State** | What code derives from the record. Code can delete and rebuild it. | Folds | The activity record (`observations`), the state of things (`integration_objects`), the people store (ADR-0127), the search index (`chunks`, `chat_exchanges`) |
| **Note** | What Alfred knows that no source owns. | The writers of section 5 | "Yash is disputing a ₹4,200 charge with Acme [cite]" |
| **Instruction** | A rule from the user to Alfred, in the user's words. | The user, through chat or a page | "Stop telling me about Ben Book" |
| **Matter** | A kind of Note: something that goes on in the user's life, short or long. | As for a Note | "The new phone: the A56 arrived on the 13th [cite]" |

**Outside the layers.**

- **Settings.** `user_preferences` holds the timezone, the feature flags, and the values about the user that code reads by a name (section 3.3, rule 10). The user sets them in the UI. They are not memory.
- **Alfred's own outputs.** Triage labels, briefings, remarks, run records, and approval rows are records of what Alfred did. They are never evidence of what the user wants (principle 5). The user's act on an output is evidence: a label correction, a dismissed todo.

**The record and the state** (owner decisions, 2026-11-15, from stores.md):

- Every integration writes to the same layers. Mail is one source among many.
- The body of each item is stored one time, in `documents.raw`. One reader for each source turns the body into the facts that every consumer reads. No consumer parses a body by itself.
- `event_receipts` keeps the record of each verified delivery, with no body.
- Each table in the state layer is a fold over the record. A fold has a version, so a rule change can replay.
- Things and their keys live in `entity_nodes`, `entity_identities`, and `integration_objects` ([context-graph.md](./context-graph.md)). A writer makes a node only when something must point at it (ADR-0127).
- A chat thread that the user deleted stays in the record. The delete hides the thread in the UI only (owner, 2026-11-24, section 6).

**The frame.** [The components of agent memory](https://www.anthropic.com/research/components-of-agent-memory) (Anthropic, 2026-11-06) has five layers:

| Layer in the article | Alfred |
| --- | --- |
| Raw record | Record |
| Notes | Notes (section 3) |
| Representations | Not used. The context graph holds the structure. |
| Injected context | The default context and the name lookup (section 6) |
| Dreaming | The nightly pass (section 5) |

Alfred has three limits that the article does not have:

- **Principle 5.** The system must not learn from itself. Only what the user did or said is evidence of what the user wants. A model output is never evidence.
- **No grader.** Alfred has no benchmark. User corrections and an owner review are the only ground truth (section 10).
- **A small data set for each user.** One pass each day over all changed items is cheap.

**The design is for any user.** Another user can own a different repository called `alfred`, or a son called Alfred. No rule names the owner's data.

## 3. Notes

A **Note** is a prose page about one subject. Each statement in it cites items in the record or the state. Each edit makes a new version.

### 3.1 The subjects

| Subject | How many | Example |
| --- | --- | --- |
| **The user** | One | "Yash works at Oliv [cite]." |
| **A thing** | One for each thing that matters to the user. The kind is an open vocabulary: a person, a company, a repository, a project, a group ("my team"), or Alfred itself. | "Issues for this repository live in Linear, not GitHub [cite]." |
| **A matter** | One for each matter, short term or long term | "The A56: the order came on the 8th [cite]; delivery on the 13th [cite]." |

- **One subject for each Note.** "Acme uses Vanta" goes in the Acme Note. That Note can link to the Vanta Note.
- **A matter can become a thing.** "The phone search" can become "the A56". The old matter closes and links to the new Note.
- **Alfred itself is a thing** (2026-11-11). The runtime config gives its keys: the hosts, and the repository from `ALFRED_DEPLOYED_REPO_OWNER` and `ALFRED_DEPLOYED_REPO_NAME` (ADR-0128). Then "alfred's issues" resolves through Alfred to its repository. This is evidence from config, not a rule for one kind.
- **Knowledge about how to work** goes in the Note of the thing that it is about. Example: "issues for my repositories live in Linear" goes in the Note of the repository or of the user.
- **Notes about other people have no extra limits** (2026-11-11). The people in the user's life are part of what the user talks about.

### 3.2 The parts of a Note

**The header** holds:

- the subject, and for a thing, its keys in the context graph: an `entity_nodes` row, an `integration_objects` row, or a key from a source (resolution.md option C, owner 2026-11-24);
- the names that no source states: the user's own words ("Rosie", "the laptop thing", an old name of a renamed repository) and the user's answer to a question;
- for a matter: open or closed; the origin, which is always noticed (Alfred saw it; no writer makes an asked matter, section 13); the lookout, if any (section 7); and the user's own words for the matter, in quotes, next to the summary (owner direction, 2026-11-24). The user later asks in the user's words ("the job hunt"), not in the model's words.

**The body** is prose. Each statement:

- cites at least one item in the record or the state (section 4);
- carries one mark: **the user said it**, **concluded, not confirmed**, or **concluded, confirmed by the user**;
- can carry when it became true and when it stopped. An unknown start stays unknown. The write time never takes its place.

A statement is in words, with no fixed field for its shape. A shift-work week is one statement, not a schema (owner, 2026-11-15).

**The identity of a statement** (owner, 2026-12-06). A statement keeps one id across the versions of its Note. A confirmation, a rejection, a use, a briefing item, and a reply bind to that id. The prose of a Note is a view of its statements.

1. Code makes the id at the first write of the statement.
2. A writer gives a disposition for each statement of the version that it read: kept, reworded, superseded by a new statement, retired with a reason, or rejected. Code refuses a version that drops an id with no disposition. This is also boundary 3 of the nightly pass (section 5.2).
3. A rewording keeps the id and the mark. A changed value is a new statement with a new id and a link to the statement that it supersedes. The new statement gets its own mark, so a confirmation never moves to a new value.
4. Code refuses a change to a number or a date under the same id of a statement that the user said or confirmed. This uses the same check as the quote anchor (section 4.1).
5. The Note stays the unit of storage: one row for each version. The statements are structured parts of the version, not rows of their own. A later search table can hold one row for each statement (section 6.1). It is a projection that code can build again, so this rule stays.

Example. Version 3 of the Acme billing Note holds `st_7f2`: "Priya took over billing from Sam on 5 Jan [mail]", concluded. The user says in chat "it's the 12th". Version 4 keeps `st_7f2` as superseded and adds `st_9a1`: "The handoff date is 12 Jan [chat message]", the user said it, superseding `st_7f2`. A briefing that showed version 3 points to `st_7f2`, so a later reply to it still finds its statement.

Rejected: the position of a statement in its version (no link to the next version, so each rule needs a text diff), and a hash of the text (a rewording loses the confirmation).

**The version.** Each edit makes a new version with its producer: the writer, the deployed commit, and the model. A new value supersedes the old one. Alfred never erases the history (owner, 2026-11-29). On Railway, the deployed commit comes from `RAILWAY_GIT_COMMIT_SHA`, or from `ALFRED_DEPLOYED_COMMIT_SHA` on an Alchemy deploy (ADR-0128).

### 3.3 The rules

1. **A Note never copies a fact that a source owns.** The GitHub integration owns the user's login. The Note links to the thing by its key, and a reader reads the current value from the source. A rename needs no repair.
2. **A name lives where its owner writes it** (owner, 2026-11-24). A repository's full name, a Linear project's name, and the display name on a mail stay in the source's row. The Note header keeps only the names that no source states.
3. **A Note exists only when Alfred has something to say that no source owns.** A person with only a mail address gets no Note: the people store already holds that person. This keeps the count of Notes small.
4. **A Note is never evidence** (principle 5). A statement cites the record or the state, never another Note and never an Alfred output. A remark cites the sources of a Note, not the Note.
5. **Valid time decides a conflict, and received time orders the work** (owner, 2026-11-30). Evidence dated before a statement that the user said is history, not a contradiction.
6. **Hold the leading reading and the material alternatives** (owner, 2026-11-29). A matter can prefer the most probable reading and not wait for a question. General knowledge can shape an expected course. It is never proof of a condition, a return, or a closure.
7. **Recurrence is not preference** (owner, 2026-11-29). Repeated flights or stays can show a pattern. A pattern is not a preference, an intention, or a move.
8. **A missing source is a coverage fact** (owner, 2026-11-29). Alfred uses the connected evidence first. It never invents a missing observation.
9. **Classes are an open list with a wildcard** (owner, 2026-11-30). The classes are places, people, work, possessions, weekly shape, and future dates, plus `other`. An `other` statement carries a kind name that the model writes, for example `other: subscriptions`. A class labels a statement or a matter for counting, routing, and eval. It never blocks one. Code counts the `other` kinds, and the owner promotes frequent kinds into named classes after some months of use. The class has no storage yet (2026-12-29). Its field comes with the writers (section 13, steps 5 and 6). A missing class never blocks capture.
10. **A value about the user that code looks up by its name lives in Settings** (owner, 2027-01-01). A statement is words with no key, so code cannot find "the city" in a Note. The place and the Background text are such values.
    - No Note copies one of these values, for the same reason as rule 1. A Note from before this rule can still have a statement of a claim with such a value. No reader gives that statement.
    - When the user confirms a claim with such a value, the confirm writes the setting. A city replaces the full place. A country only completes the confirmed city that the setting holds, and it replaces an earlier confirmed country of that city.
    - When the setting cannot take the value, the confirm is refused and changes nothing. The two cases are a text that is too long, and a country with no confirmed city in the setting. The proposal stays on the page and says why (agent decision under principle 6, 2027-01-01).
    - A prompt that gets the front of the user Note gets these values too, with the mark `set_by_user` (section 6.1).
    - The employer, the job title, and the work summary are not such values. They are a part of the bio (owner, 2027-01-01). They stay words, in the Background text or in a statement. No reader gives one of them a field of its own, because a fixed list of fields fits only some people.

### 3.4 The use rule for a concluded statement

A statement that Alfred concluded, and that the user did not confirm, is usable as weak evidence. Its mark is visible to the model: "concluded, not confirmed by you" (owner, 2026-11-14).

- It never closes a loop (ADR-0109).
- It never lowers a security label.
- It can guide safe research (owner, 2026-11-29).
- A reply draft can read it. But it alone never supports a factual statement in a draft. A confirmed statement or a raw source must support it (`REPLY_GATHERED_OBJECT_SUPPORT`, owner, 2026-11-23).

**Unconfirmed is a lasting state, not a backlog** (owner, 2026-11-30). Alfred does not ask about each statement. The effort follows use:

1. **Corroborate with no extra call.** When the nightly pass reads new independent evidence that supports a statement, it adds the citation. Repeats from one account or one sender are not independent. This never confirms a statement.
2. **Go deep only when needed.** A deeper search runs for a statement only when a consumer depends on it.
3. **Ask last.** When a consumer needs the statement and the evidence cannot settle it, Alfred asks through the P.S. or the next chat (section 7).

**Idle retirement** (owner, 2026-11-30). A concluded statement that stays unconfirmed, gets no new evidence, and has no recorded use for 90 days retires with the reason `idle`. The history stays. A statement that the user said or confirmed never retires for idleness. Code applies this rule from timestamps.

**When the user asks for a check** (2026-12-25, [harness decision 31](./harness.md#36-the-run-record-and-the-budget)). The request itself is a reason to look deeper. A possible explanation can stay in the answer. To keep it in a Note, the writer must cite the underlying evidence and mark the statement “concluded, not confirmed”. A request to check it gives no confirmation. If the evidence disproves it, correct the answer now. The writers in section 5 record the change under sections 3.2 and 4.2 so the old version remains available to explain a past answer.

## 4. Evidence and the check

### 4.1 What a statement cites

A citation points to one item in the record or the state: a chat message, a mail, an activity row, an object-state fact, or a page snapshot.

**A citation to chat points to one user message in its thread.** The check reads the full thread around that message, not one quoted line. A user seldom states a fact in one complete sentence. A later message in the same thread can change the meaning, for example "no, I meant the other one". This replaces the rule of 2026-11-11, where code found the quoted words in one user message.

**A chat citation also carries a short quote** (owner, 2026-12-03). The quote is an anchor, not the proof. Code finds the quote in the cited user message. The full thread still decides whether the statement is supported. The anchor catches a value that the model computed and marked as the user's words. Example: the user wrote "Friday", and the model wrote "Friday, December 4, 2026" as `user_said`.

Code checks what it can check. The model judges the rest:

| Check | Owner |
| --- | --- |
| The cited item exists and belongs to the user. | Code |
| For "the user said it", the cited item is a user message, or the user's own edit that gives new text. A confirmation alone is not the user's words. | Code |
| The quote of a chat citation occurs in the cited message. Each number and date in a `user_said` statement occurs in its quotes. | Code |
| The cited item is older than the Note version that cites it. | Code |
| The thread, read whole, supports the statement. | Model |

**The reference shape** (agent decision under principle 6; owner accepted, 2026-12-06). One vocabulary of item kinds lives in `@alfred/contracts`. Each kind has one name, one id shape, and one parser. Each use of a reference is a typed subset of that vocabulary:

| Subset | What it may hold | Today |
| --- | --- | --- |
| Evidence (a citation) | Items in the record and the state only: a chat message, a mail, an activity row, an object-state fact, a page snapshot, a user edit | `claimEvidenceSchema` |
| Authority (ADR-0115) | A user message, an Instruction, an approval, a policy code | `attributionAuthorityRefSchema` |
| A thing | A key from the context graph (the `ThingRef` of ADR-0122) | `contextObjectRefSchema` |
| A card source (ADR-0132) | What a proposal shows to explain itself | Not built |
| A shown item | What a briefing item or a remark pointed to, including a Note statement by its note, statement id, and version (section 3.2) | Free strings on a briefing section |

- The evidence subset has no kind for a Note statement and no kind for an Alfred output. So the type itself keeps rule 4 of section 3.3: a Note is never evidence.
- A shown item stores its typed references, so the owner can audit what Alfred pointed to and what a reply binds to.
- The references fix what an item points to, not its words. The composer writes its own words, and it follows any Instruction of the user about tone or length (core-agent.md §5).

**A deleted chat stays citable.** A delete is a soft delete. Alfred never purges a deleted chat for now (owner, 2026-11-24). So a citation never points to nothing.

**Who wrote the evidence** (owner direction, 2026-11-24). One statement can have evidence from several writers. The user's setup tells who each writer is:

- a chat turn: the user;
- the runtime config: the operator of the deployment, who is the user when the user controls the system;
- a source fact: the provider;
- a mail or a page: its sender or its site, a third party unless it is the user's own;
- an Alfred output: Alfred. It is never evidence.

**Mail authorship.** Only the Gmail `SENT` label shows that the user sent a mail (#1889). A `From:` header proves nothing. A statement from a sent mail is still concluded, not said by the user.

**A user edit to an Alfred output is evidence.** Today these are the `todo_events` rows with the cause `edited` or `dismissed`. The model judges what the edit says. One edit can be enough, for example a corrected due date.

**Web research is evidence, and the model judges its credibility** (2026-11-11). For a normal person, most pages are pages that the user controls. The weak link is the model's synthesis, not the page. So each statement cites the page for that statement, with the URL, the domain, whether the user controls it, and the fetch date. A text snapshot of the page goes into the record, so the check can read it again.

### 4.2 Guarantees on a change

These rules come from the check job of 2026-11-11. The nightly pass now does that check (section 5.2).

| Guarantee | Owner |
| --- | --- |
| Each cited id exists, and the host call ledger shows that the run read it. | Code |
| A concluded statement whose evidence is all gone retires (reason `evidence_gone`). | Code |
| A change never erases history. | Code |
| One run changes at most `max(3, 15%)` of the existing statements that it checks. The other changes wait for the next run. A run for a bad producer that the owner starts has no cap. | Code |
| A statement that the user said is never called wrong for its own time. | Code |
| A statement that the user said is superseded only by evidence dated after the user said it. | Code |
| Supersede a statement that the user said, or ask the user: this depends on the content. | Model |
| When the nightly pass supersedes a statement that the user said, Alfred tells the user. The notice comes in the next briefing or chat, with the evidence and a one-step revert. | Code |

A statement that the user said is the authority for its own time, not forever. "I am a junior engineer" was true when the user said it. A later mail about a promotion can supersede it.

**A user correction wins at once.** It becomes a statement that the user said, and it supersedes the old statement.

**A rejection is a statement.** When the user says "that is not true", the Note keeps "you said X is not true [cite]". Alfred proposes X again only on material new evidence or a new user request (owner, 2026-11-30). A model-judged need does not count.

**"Forget" and "not true" are two acts** (owner, 2026-12-30). "Forget" stops all use of a value. It does not say that the value is false. "Not true" is the rejection above.

- A forgotten statement retires with the reason `forgotten` and the time of the act. The version keeps the words, because Alfred never erases the history.
- No Note reader gives a forgotten statement. A Note with only forgotten statements does not appear.
- `rejected_inferences` still stops a new proposal of the same value (built).
- The memory page has the two acts on each statement (built 2027-01-01). Each one also ends the claim of the statement, and `rejected_inferences` gets the value. An edit does the same for the old value.
- **The words identify the value** (agent decision under principle 6, 2027-01-01). A statement has no key, so each act reaches each active statement of that Note with the same words, and each proposal with them. The case and the Unicode form of the words do not count.
- **The Note also stops a proposal.** Alfred does not propose words that a statement of that Note holds now, or that the user rejected, forgot, or replaced with an edit. Code compares words, not meaning: after the user rejects "I work at Newco", Alfred can still propose "Employer: Newco".

**A bad producer.** When a producer version is found bad, the next nightly pass checks all statements from that version.

**Why the cap.** A model that finds half of memory wrong is more likely to be wrong itself. The owner's start is the authority for a larger change.

## 5. The writers

**Two writers only, and neither one blocks a reply.** The extraction cron, mail capture at ingest, and the old chat capture all go (section 9). No other run writes a Note. A background run under the harness keeps what it read in the record, and the nightly pass can read it there.

**The memory page is a direct writer for the acts of the user** (owner, 2026-12-30). "Two writers only" is about the writers that conclude from evidence. The page concludes nothing. It writes an act of the user at once, and it stays when the two writers exist.

**The page reads and writes Notes** (built 2027-01-01, `knowledge/note-writes.ts`).

- It shows each current Note with the statements that hold, and the mark of each one in words: "You said it", "You confirmed it", or "Alfred concluded it".
- The acts on a statement are edit, pin, forget, and "not true". An edit makes a new statement that the user said, and it supersedes the old one.
- The reject of a proposal acts only on a claim that is still proposed, at the version that the user saw. So an old tab cannot remove a statement that the user confirmed in a different tab.
- The browser makes the id of the new statement, so a repeat of the same act changes nothing.
- An act on a statement also ends its claim in `user_facts` in the same transaction. So a reader by key finds nothing, and never the old value.

**The proposals stay in `user_facts` until the writers exist.** The user confirms or rejects one on the memory page. The same transaction then writes the next version of the Note (`knowledge/claim-notes.ts`), so a confirmed proposal becomes a statement at once. This is the only part of the sync of 2026-12-29 that is left.

A chat or a workflow freezes the front of the user Note (section 6.1) in its prompt. It gets a changed Note as a `[system]` note before its next model call (owner, 2026-12-30).

- **The new version replaces each earlier one,** also the one in the prompt. The run does not use an earlier statement that is absent, unless a new read of the Notes gives it. "Forget" stops all use of a value (section 4.2), so the run then behaves as a new run does.
- The note does not name the forgotten words, because that writes them into the transcript again.
- A change that touches only hidden statements sends no note.
- **The residual risk.** A tool result of the same run can still hold the forgotten words. A run is not told of a change to a hidden statement.

The built behavior (2026-12-30):

- A run that starts after the commit reads the corrected value.
- A `[system]` note with a changed Note never lets a run fetch an address.
- A briefing that already started gets no changed Note. The correction reaches the next briefing.
- The page and the seed script use one rule to turn a claim into a statement.
- The statement carries the id of its claim (`claimId`) until `user_facts` goes. So an act on a claim finds its statement by id, not by its words.
- A rejection of a proposed claim leaves no statement, because the proposal never had one. `rejected_inferences` keeps the rejection. A statement for each rejection (section 4.2) stays the target for the writers.
- A Note cannot cite a web page until the record holds a snapshot of it (section 4.1). So the statement of a confirmed web claim cites the confirmation only. The row of the claim keeps the page.
- When a source of a confirmed claim is gone, the statement also cites the confirmation without that source (owner, 2027-01-01). So the user still sees the value, and can edit or forget it. The row of the claim keeps the id of the source. When the source goes after the confirm, the next write of the page or the seed script drops its citation.
- A claim that cannot move for a different reason stays in `user_facts`. It never fails the write of the user. A reader by key can still give its value, and a log line names it.
- A Note that does not parse costs that Note only. Each reader of more than one Note, and the prompt, skips it. A claim about its subject does not move until the Note is valid again, so no second Note of that subject starts. Alfred proposes nothing about that subject, because the Note can hold a rejection. A log line names the Note.

### 5.1 The thread worker

- **When.** After a chat thread is quiet for a short time, for example 2 minutes. The exact value is a default that can change. It also runs for each changed thread before the nightly pass.
- **What it reads.** The messages since its last run, with the full thread as context. This is the evidence rule of section 4.1.
- **What it does.** It edits Notes, opens matters, and records corrections and rejections. Most runs return "no change". That answer is the classification, so no separate classifier runs. A classifier would see only part of the thread, and the full thread is necessary.
- **The model.** Claude Haiku 5.5. The cited-write eval gave it 0.87 (ADR-0077 amendment of 2026-12-03).
- **The chat call gets nothing new.** No write tool and no memory-write rules go into the chat prompt.
- **The same thread sees a correction at once,** because the correction is in its transcript. Other threads see it after the worker runs.
- **No asked watch** (owner, 2027-01-01). Alfred stores no watch from words such as "keep an eye on this". These words can mean anything, and the briefing already tells the user what is important. When the user wants to know, the user asks ("did my refund come?"), and chat checks the sources in that turn. This replaces the asked matter of 2026-11-12.

### 5.2 The nightly pass

- **When.** One time each day, offline (owner, 2026-11-29: gap work runs on the offline cadence only).
- **What it reads.** The day's record from every integration: chats, mail, activity, changes of state, and the user's edits to todos. For one user this is about 100 to 300 activity rows and 50 to 150 mails each day (2026-11-12).
- **One generic workflow for every source** (owner, 2026-11-30). Any new evidence can change what Alfred knows: a mail, a chat turn, a provider event, or a new integration connect. Producers add candidates as events happen, and the pass judges them in a batch.
- **What it does.**
  - It edits Notes, and opens and closes matters. It opens a matter for an observed item only when the item is important to the user's life (owner, 2026-11-13 and 2026-11-14). Life includes what happened *to* the user. An item about a thing with a key also goes to the loop of that thing.
  - It matches new items against the open lookouts, and searches the Notes for links that no lookout foresaw (the fashion college).
  - It marks the statements that it concluded, checks the citations in the Notes that it changed, adds corroboration, and retires idle statements.
  - It writes remark records and the candidates for the P.S. (section 7).
  - It [checks for conflicts](./personalization.md#6-revisit-decisions-when-circumstances-change) between active Instructions, workflows and changed circumstances. It can propose a follow-up. It leaves the user's decisions in force.
- **How.** A Code Mode program (ADR-0124) with read host functions. Its writes go through one path that code checks (section 4).
- **The model.** GPT-6.2 Sol (`gpt-6.2-sol`) at `high` (owner choice, 2026-12-03). It is also the escalation target of the harness ([harness.md §3.7](./harness.md#37-escalation)). The research compared it with GLM 5.4 and Claude Opus 5.5 ([the model note](../research/2026-12-03-nightly-pass-model.md)). The owner chose not to pay for a three-model eval. Sol omits key facts more often than other models, so code boundaries hold that risk ([the boundaries note](../research/2026-12-03-nightly-pass-sol-boundaries.md)). The first boundaries, in build order:
  1. **Closed-set citations.** Each call gets local ids for its input items, and a strict schema accepts only those ids. Code maps each id to a row. A Note and an Alfred output have no id, so they cannot be cited.
  2. **One run is all or nothing,** and it is safe to run again. Each Note version carries its producer. A bad night writes nothing, and one bad producer can be reverted.
  3. **A disposition for each input item, for each statement of a Note that it changes (section 3.2), and a status for each open matter that it read,** with one repair call for the gaps. Code sees a silent skip. A wrong dismissal stays a model judgment.
  4. **Links are records.** The rules for a security notice and the cap on the P.S. are code rules on those records.
  5. **A support check for each statement** by Haiku 5.5, which fails closed. This boundary is weak: models of different families often make the same error.
  - The route sends `high` and `store: false` explicitly. The API default is `medium`. A probe on 2026-12-03 reached Sol through the gateway, so the 401 of 2026-11-18 is gone.
- **Routine evidence work needs no permission prompt** (owner, 2026-11-29). The gates of ADR-0130 for secret, unclassified, and high-risk reads stay. The pass records a blocked read and skips it.

**The cost of this design.** A fact from a mail this morning is not in a Note until the nightly pass. During the day, the model still finds it with a Code Mode read of the record.

### 5.3 Instructions

An **Instruction** is a rule from the user to Alfred, about what to do or not do.

- The user is the authority. Alfred never infers an Instruction, never rewrites it, and never asks for a confirmation of it.
- [Personalization §§4–5](./personalization.md#4-apply-first-then-advise) distinguishes clarification before a write from optional advice after it. A clear, specific request can authorize a narrow exception. Alfred acknowledges it in chat and keeps the general Instruction intact.
- **Two texts** (owner, 2026-12-07; [harness.md](./harness.md) decision 26). The user's words stay as the user wrote them, with a link to the source message. **Alfred's reading** is one sentence that the model writes at save, from the full thread, in the shape "what it is; when it applies". It resolves words such as "that" or "him", which need the thread. It is a separate field (`directive`), marked as Alfred's, so it is not a rewrite.
  - The chat reply at save states the reading, so the user can correct it in the same turn. A correction makes a new revision. The user's words never change.
  - The index searches both texts, and a run sees both (harness.md §4.1).
  - **The user's words win.** When the reading and the words disagree, the model reads the source thread through the evidence link before it acts.
- It lives in its own table, `instructions` (built 2026-12-05, migration 0190). The revision counter of ADR-0113 moved with it.
- The move had two releases. Migration 0190 copied the rows and kept the `user_facts` rows, because the server of the last release read them until the new server was healthy. Migration 0191 copied the rows that the last release wrote, deleted the `user_facts` rows, and added a CHECK that refuses the key.
- It can have effects that code enforces, as the standing instructions have now (ADR-0106, ADR-0121).
- "Keep my replies short" is an Instruction. "Yash seems to prefer short replies", which Alfred concludes from edits, is a statement in the user Note.
- The write path stays as now. Chat saves an Instruction with no card only when code finds its words in a user turn of the thread. Otherwise the user approves a card (ADR-0130 amendment, 2026-11-23).

## 6. What a run sees

### 6.1 The default context

- **The front of the user Note** goes in the cached part of the prompt. It changes about one time each day, so the cache breaks about one time each day.
- **A ranked list of Notes** goes in one time, at the first message of a thread, like the time note. A thread keeps the list that it started with. Each line holds the title, the names, and the status of one Note. A token cap sets the length of the list.
- **No full index of Notes.** It grows with the Notes, so it does not scale. Code Mode search covers the rest.
- **State is not in the default.** Todos, loops, and activity are Code Mode reads that the model makes when it needs them.

**The front of a Note** (owner, 2026-12-30). A version keeps every statement. A run gets the front: the statements that fit in a fixed size, and one line that counts the statements that are not shown.

- **The limit** is 12,000 characters of statement lines in the prompt, about 3,000 tokens. It is an estimate to review with use. When statements are hidden, one log line gives their count and the characters used, with no words of a statement.
- **The order for a place:** what the user said or confirmed, then the unconfirmed statements. In each group, the newest comes first. The order never reads the count of uses. That count breaks the cache, and it keeps the shown statements on top.
- **The order is strict.** The front stops at the first line that does not fit. A shorter statement after it does not take the place.
- **A very long statement is cut in the prompt,** at about 1,000 characters. A mark outside the `<untrusted>` element says so. The Note keeps the full words.
- **The count line** gives the number of current statements that are not shown, and how many of them the user said or confirmed. It tells the model that an absent statement is not an unknown one. It also gives the `ref` of the Note, so a run can read the full Note with no `list` first.
- **A statement that the user said can leave the front with no notice** (owner, 2026-12-30). It stays in the Note and in the search. It is not superseded, so the notice of section 4.2 does not apply. The memory page shows each statement that holds ([the ADR-0137 amendment](../decisions/ADR-0137-memory-is-notes-with-checked-citations-and-instructions-are-separate.md#amendment-2026-12-30-a-run-gets-the-front-of-the-user-note)).
- **The user can pin a statement to the front** (owner, 2026-12-30; built 2027-01-01). When the pinned statements do not fit, Alfred refuses the new pin and asks the user to remove one (owner, 2026-12-30).
  - **Where it is stored** (agent decision under principle 6, 2027-01-01): a list of statement ids in a nullable column of `notes`, on each version of the user Note. It is not a field in a statement, for the same reason as a selected front (below): the parser of an older build drops an unknown field. Null means that the writer of the version did not know the pins. Then the next writer takes the list of the last version that has one.
  - A pinned statement goes in the front before each other statement, and the prompt shows it first. The limit for a very long statement also applies to a pinned one, and the page says so. Only the user Note has a front, so only its statements can have a pin.
  - When the user edits a pinned statement, the new statement takes the pin. A statement that ends, for each other reason, loses it.
  - An edit of a pinned statement never fails. So the pinned statements can become larger than the front, and then the last of them stays out.
  - Only an act of the user sets or removes a pin. The thread worker and the nightly pass copy the list.
- **The values from Settings** (section 3.3, rule 10) are lines of the front, before the statements. They have their own length limits, and they take no room from the statements. A change of one reaches a run as a changed Note does (section 5).
- **The other readers have a limit too.**
  - A list or a search gives 8 statements of each Note, and the count of the statements that hold.
  - A search puts the best match first. Between equal matches, a statement from the user comes first, and then the newest. It also gives the count of the statements that match.
  - `alfred.notes.get` gives pages of at most 50 statements, and its total also counts the history.
  - Each page of the three reads also ends at a size under `MODEL_RESULT_MAX_BYTES`, so the next page skips nothing. One item always goes in. Thus the result limit can still cut one statement that is larger than a page.

*Built 2026-12-30:* the limit, the order above, the count line, and the pages. *Not built:* a front that a writer selects. It is a list of statement ids in a nullable column of `notes`. It is not a field in a statement, because the parser of an older build drops an unknown field. When a selected front exists:

- An ended statement leaves it, and a successor takes the place of the statement that it supersedes.
- The order above becomes the fallback. Until then, the order above is the only rule.
- Code refuses a front that is too large from a model. A write of the user never fails: its statement goes in, and the last one leaves.

**The search has no index now.** A table with one row for each statement comes in one of two cases. The 95th percentile of the search time is more than 200 ms, or a search by meaning starts.

**The main risk** is a word search that misses a hidden statement: "book dinner" does not find "peanut allergy". The pin is the first protection.

**The present order is safe only while the Notes are small.** Production has 3 claims in 2 Notes (the seed of 2026-12-29), so no statement leaves the front. The dependency: no writer that concludes from evidence fills a Note before the pin exists. Section 13 has that order: the memory page with the pin (step 4) comes before the thread worker (step 5).

Rejected:

- **A rolling summary.** It loses the ids and the marks.
- **A search with no front.** The run does not know what it missed.
- **Deltas between versions.** They reduce the storage and not the prompt, and an older build cannot read them.
- **Rank and cut at read time only.** An old allergy falls below 50 newer confirmed statements. It is acceptable only as the fallback until a writer selects the front. The code has only that fallback now.

Deferred:

- **A `get` by status or by statement id.** No reader needs it before a briefing binds to a statement id (section 3.2).
- **One `<untrusted>` element around the full list.** The `field` of an element names one value ([untrusted-text.md](./untrusted-text.md)), and the marks must stay outside the element.

**The growth of the versions** is an estimate from the design proposal of 2026-12-30, not an owner decision. One new statement and one version each day give 360 MB in 5 years. One each week gives 7 MB. Look again at 1 GB, or when one version is larger than 1 MB.

**The first ranking formula.** The list changes as use changes. The formula reads only columns on the Note:

1. a matter that the user asked Alfred to watch;
2. an open matter;
3. the last time that a turn used the Note;
4. the count of uses in the last 30 days;
5. the last update.

**The count is honest.** A Note that is in the default list does not count as "used" from that alone. If it did, the top Notes would stay on top forever. A name match or an explicit read counts. The use log is the data for a better formula later.

### 6.2 The name lookup at the start of a turn

1. **Code finds candidates before the first model step.** It matches the words of the user's message against the names in the Note headers and the current identity values in the context graph: logins, addresses, `owner/repo`. The match is normalized text, and `owner/repo` also gives `repo`. The Postgres extension `pg_trgm` covers small typos. The lookup queries the rows, so it is always current.
2. **The model gets the list of what exists** (owner, 2026-11-24). The kinds are data, not a list in code. The list has one line for each source and kind that Alfred can read, with a count and the last sync time.
3. **The matched Notes go next to the user message that matched them,** not in the system prompt. Context must show the state at its position in the transcript.
4. **The model reads the request before it reads a source** (owner direction, 2026-11-24). It decides which candidates the request fits. "Is it green?" fits a repository. "How is he doing at school?" fits a person.
   - One candidate fits: read only that one.
   - More than one fits: ask before any read, with `system.ask_user` (ADR-0099).
   - The user wants more than one ("both"): read each, and keep each answer separate.
5. **The model builds the read and runs it in Code Mode** (ADR-0124), with the fewest tools and the fewest tokens (owner direction, 2026-11-24).
6. **A miss is a signal.** A loose description is a search. A miss is logged as `none`. A frequent miss shows where a name is missing.

**The code is shaped by the outcome, not by the kind of reference** (owner, 2026-11-24). The kinds of reference are tags on eval cases. Each resolution ends in one outcome:

| Outcome | What Alfred says |
| --- | --- |
| One thing | It names the thing that it chose, so a wrong choice is visible. |
| A set | It states the coverage: the sources that it read, and the ones that are not connected or stale. |
| An episode | It states how far back each store that it read goes. |
| An item that Alfred showed | It names the item. That item is never evidence of what the user wants. |
| None | It says that it has no record. |
| A question | It asks with the candidates, as outcomes. |

**Links between things** (owner, 2026-11-24, resolution.md option C). A link joins two keys, and a reader resolves each key to its row. The key is the `ThingRef` of ADR-0122 decision 3c. A key with no row is an open thing. It needs no minted node, and a row that arrives later matches with no backfill.

**The link index** (owner, 2026-12-07). One `links` table holds each link between two things, with its history. Alfred has no graph database (context-graph.md).

```
links(from_key, to_key, kind, valid_from, valid_to, source)
```

- **It is a projection.** Code can delete it and build it again from its sources. It is never evidence (section 3.3 rule 4). A reader that needs the evidence follows `source`.
- **It has two sources.** A Note statement gives a link as a structured part of the statement: two keys and a kind. The row cites the stable id of the statement (section 3.2). A provider fact gives a link such as "this PR belongs to this repository" (ADR-0122 decision 2). The row cites the fact.
- **The link writer checks each source** (2026-12-29). No link writer exists yet. The table proves only that a cited fact exists and that a statement id has the correct shape. Before a reader relies on the table, the writer must do these checks:
  - It finds the source under the user of the link. For a statement, it finds the statement in the cited Note.
  - It takes only an `object_state` fact from a provider. Ordinary activity is never the source of a link.
  - It builds the two ends, the kind, and the valid time again from the source. It does not take them from its caller.
- **`kind` is an open list with a wildcard** (section 3.3 rule 9): `works_at`, `reports_to`, `member_of`, `family`, or `other: landlord`.
- **The history stays.** When a statement is superseded or retired, its row gets a `valid_to`. The new statement gets a new row. "Who was my manager in March?" is a query on valid time (rule 5).
- **Two times, as in section 6.4.** `valid_from` and `valid_to` say when the link was true. The record time is the `created_at` of the `lifecycle_dates` helper (owner, 2026-12-07). A rebuild resets `created_at`, so the received time of the source stays the authority for "what is new".
- **A hierarchy is a recursive query** in Postgres, for example the user → `works_at` a company → `member_of` a team → the people in it.
- **The user's world is not one tree.** One person can be a colleague and a friend, and a family has no order of rank. The links give the structure. The order of importance is closeness to the user, and the people store gives closeness from evidence (ADR-0127).

**A thing with no key from a source** (owner direction, 2026-11-24). "My son Alfred" has no address and no row. The user's words give the first key, scoped to the user. Cold-start research is the first source for the people around the user until a better one exists. Later evidence, for example a mail address, is linked to that key with both evidences. Cold start needs a revamp (owner, 2026-11-24).

### 6.3 Past chats

Owner decisions, 2026-11-24 ([#1854](https://github.com/99Yash/alfred/issues/1854)):

- Each chat exchange (the user's message and Alfred's reply) is embedded in `chat_exchanges`. Each message id cascades from `chat_messages`.
- Chat-time recall excludes the current thread.
- The number of recalled exchanges is a default for now, with no similarity floor. Evals set the values.
- A recalled user turn is the user's own words. A recalled reply is Alfred's output. It is never evidence, and it names the model that wrote it.
- An exchange that an earlier message of the thread recalled is not recalled again.

**A deleted chat** (owner, 2026-11-24):

- A delete hides the thread in the UI only. The messages, their attachments, and the Notes that cite them stay.
- Recall and search still read a deleted chat. A recalled turn from it carries a "deleted" mark, with the time of the delete and the chat title. When Alfred uses it, Alfred names the chat and says when the user deleted it.
- The mark is saved at recall time, so an older prompt keeps its bytes. `alfred.record.get` reads the live mark.
- A delete stops the share links of the thread, cancels its running turn, and refuses a new message to it.
- No restore UI exists.

### 6.4 Time

Each row in the record and the state carries two times, each with one meaning (stores.md, 2026-11-15):

| Time | Meaning | Example |
| --- | --- | --- |
| Happened | When it happened, by the source's clock | The sent time of a mail, `pull_request.merged_at` |
| Received | When Alfred got it | The ingest time |

- An order uses the happened time. The received time answers one question: what is new since the last pass.
- **A briefing is a pass** (owner, 2026-11-15). It picks the mail that Alfred received since the last briefing, and orders it by the sent time.
- **A webhook document's time is its arrival** (owner, 2026-11-15). For GitHub, `documents.authored_at` is when the delivery arrived. The act's own time is on its activity row.
- The model gets the time now and the user's zone. Each time that a reader gives the model is in the user's zone, with the weekday. A row with no source clock says so.
- **A time in the future is a fact in the source's words** (owner, 2026-11-15). Code does not parse an expiry into a column. Reminders from such a time are on hold.
- Every range and every selector uses the happened time. An unknown edge of a range stays unknown.

## 7. Speak: remarks and the P.S.

**A remark** is a short sentence or a question, never an action. It quotes the stored pieces that it joins. Code checks that each quote occurs in the stored text.

- **Silence is the default.** At most 3 remarks each day (owner, 2026-11-11). The others wait, and the next pass judges them again.
- **Status and tone follow the impact and the certainty** (owner, 2026-11-13). A matter that observed items opened, and each uncertain join of the user's own actions, is a question: "was that you?". An impactful item that happened to the user is a plain statement of the fact and what it costs to ignore. A small one is a passing clause.
- **A remark on a security notice asks, and it never makes the notice look safe.** Triage owns the security label (ADR-0121). A remark never changes it.
- **Where.** In the briefing and in the next chat. Each remark is a stored record, so a reply in chat binds to it. A remark counts as content, so a quiet morning with a remark still gets its briefing.
- **Conversational follow-up is wanted** (owner, 2026-11-29). A relevant question inside chat can be content. The push stays limited to asks, results, and confirmations ([core-agent.md §4](./core-agent.md#4-the-push)).

**The remark record** (owner, 2026-12-06). A remark is the one record of what Alfred tells the user outside the user's own request. The thread worker or the nightly pass writes it before any surface shows it.

- It holds its kind, its references (the shown-item subset of section 4.1), and a status: pending, shown, delivered, answered, or lapsed.
- A remark never acts. When it carries a yes or no action, it points to an ADR-0132 proposal in `action_stagings`, and the proposal holds the action. A P.S. ask points to a proposal to confirm a statement. A notice that the nightly pass superseded a statement that the user said (section 4.2) points to a proposal to revert it.
- **Delivered comes only from the send result of the surface,** never from the compose step. A briefing remark is delivered when the briefing is sent and its mail is accepted. Opens are not tracked. A chat remark is delivered when a completed reply holds it. After a suppressed or failed send, the remark stays pending, and the next pass judges it again. This extends the rule of `surfacedDocumentIds` on the briefing row to each remark.
- **A delivered remark that gets no answer does not come back,** unless material new evidence arrives. Silence is not confirmation.
- A reply binds to the remark, and through its references to the exact statement and version that the user saw (section 3.2).
- The composer writes the words. The record holds only what the remark pointed to and whether it reached the user.
- Ordinary briefing content (loops, activity, mail) gets no remark. Its typed references stay on the briefing section.

Rejected: references only on the briefing and on chat messages (the daily cap, the wait for the next pass, and the guaranteed notice would each read two surfaces), and remarks in `action_stagings` (a plain remark has no action, and ADR-0132 keeps suggestions apart from policy asks).

**The P.S. to confirm memory.** The briefing can end with a P.S. that asks the user to confirm what Alfred learned.

- At most 1 or 2 items.
- The candidates are statements marked "concluded, not confirmed". The filter is strict: only a statement that a consumer depends on, or that has a large effect.
- Each item cites its source.
- **Silence is not confirmation.** A statement that the user does not answer stays unconfirmed.
- Verification asks use the existing ask surfaces: the briefing and the next chat, inside one attention budget, as an ADR-0132 proposal (owner, 2026-11-30).

**The lookout** of a matter says, in the model's words, what would move the matter forward. Example: "a refund, a reply from Acme support, a chargeback notice". A closed matter has no lookout.

- It lives 90 days from the last time that the user mentioned the matter, or from the last hit (owner, 2026-11-11).
- An item-opened lookout lives 30 days from the opening or the last hit. When the user mentions the matter, it gets the normal 90 days (owner, 2026-11-14).
- After that, the lookout is not matched. The matter stays for recall.

**The user's reply.** The thread worker handles it.

- **Yes.** The statement gets the mark "concluded, confirmed by the user", and it cites the new item and the reply. The remark is an Alfred output, so it is never a citation (section 3.3, rule 4). The reply binds to it as context. The worker ends or rewrites the lookout.
- **No.** The Note records that the link is wrong. Alfred does not make that link again.
- **No, to a remark on a security notice.** This is an alarm, not only a wrong link. In the same turn, chat says plainly that another person may have access, and it helps the user secure the account (owner, 2026-11-14). Neither answer changes the triage label.
- **"Forget that".** Alfred retires the statement, and no run reads it from a Note (section 4.2). The meaning for a full matter is open (section 12).

**A hand-off to the loops.** A recall can find the key of a thing, for example the URL of a ticket in a mail. Then a loop verifies it from its own source (ADR-0122 decision 3c). A Note joins by meaning when no key exists. A loop joins by key, with a stronger proof.

## 8. What the model owns, and what code owns

| Question | Owner |
| --- | --- |
| What is worth a statement or a matter, and what would move a matter forward | Model |
| Whether the full thread supports a statement | Model |
| Whether a new item is related to a Note | Model |
| The words of a remark and of the P.S., and which links are the strongest | Model |
| Which candidate a request fits, and when to ask | Model |
| Each citation exists, belongs to the user, and is older than the version | Code |
| No statement cites a Note or an Alfred output | Code |
| No Note reader gives a forgotten statement (section 4.2) | Code |
| A Note never copies a fact that a source owns | Model; the weekly review checks it |
| The change cap, the rules for statements that the user said, and the revert notice | Code |
| At most 3 remarks each day; the lookout lives | Code |
| A remark never acts and never changes a triage label | Code |
| A concluded statement never closes a loop and never lowers a security label | Code |
| Idle retirement from timestamps | Code |
| An Instruction is only the user's words | Code |

## 9. Stores: what goes and what stays

| Goes | What replaces it |
| --- | --- |
| The extraction cron and `memory_extraction_status` | The nightly pass |
| The old chat memory capture | The thread worker |
| `user_facts` | `notes` (new) and `instructions` |
| `memory_chunks` | Search over Notes |
| `rejected_inferences` | A rejection is a statement in the Note |
| The demo `notes` table and the `/notes` page (they hold nothing) | The new `notes` table |
| `entity_profiles`, `entity_edges`, `entity_co_occurrence`, the projection run tables, `entities`, `entity_relations`, the significance score | Already decided (ADR-0127, owner, 2026-11-16) |

| Stays | Why |
| --- | --- |
| `documents`, `chunks`, `chat_threads`, `chat_messages`, `chat_exchanges`, `observations`, `integration_objects`, `entity_nodes`, `entity_identities` | These are the record, the state, and the context graph. Notes cite them and link to them. |
| `user_preferences` | Settings, outside memory |

**The rule for the old data in `user_facts`.**

- Standing instructions move to `instructions` with no change.
- Rows that the user said or confirmed become statements in the first Notes. Their evidence becomes the citations.
- The unreviewed proposals go, with no migration. The nightly pass can find again from the record anything in them that is true.
- **The deletes come last.** The new tables and readers ship first. The old tables go when nothing reads them.
- **The page snapshots come before the delete of `user_facts`** (a dependency, found 2026-12-30). Until the record holds a snapshot, only the claim row keeps the web page of a confirmed claim (section 5).

## 10. How we know that it works

Every signal is a Postgres row that Alfred owns. Langfuse input and output capture is off in prod.

- **The record of each nightly pass.** It holds the commit, the model, the program source, and the host call ledger with a hash of each item read. It also holds the changes, the count of items not checked, and the token cost.
- **The producer on each Note version,** so a bad producer is one query.
- **The resolution log:** one row for each name that a turn resolves, with the candidates and the outcome.
- **The use log:** each name match and each explicit read of a Note. It feeds the ranking (section 6.1).
- **User corrections and rejections,** each linked to the statement that they correct. These are the ground truth.
- **A capture miss.** A change that cites evidence older than the last pass shows that a writer missed it. Each one becomes an eval case.
- **A recall miss.** When the user names a link that Alfred did not make ("by the way, the Acme refund came"), it becomes an eval case. A wrong answer to a question of the user is the most important case, for example a "yes" when the mail says only that the refund started.
- **The weekly review.** The owner reviews a sample of about 10 changes, with their evidence. Each answer becomes a labelled eval case.
- **A back-test on the owner's history.** Replay months of chats, mail, and activity through the writers. Count the links that they catch, and read each matter that they open. The A56 trail is a named security fixture (owner, 2026-11-30).
- **The cited-write eval** grades the thread worker and the nightly pass. For the nightly pass on Sol, it needs cases for omission: a fact in the day's record that a Note must keep.

Until a UI exists, a script prints the weekly report and the review sample.

## 11. Theory state and code state

| Part | Theory | Code | The gap today |
| --- | --- | --- | --- |
| Notes: subjects, header, cited statements with stable ids, one row for each version | Settled | Partly (2026-12-29) | Migration 0208 drops the demo table, and migration 0209 adds `notes` with one row for each version (`packages/db/src/schema/notes.ts`). The full header is on each version. A statement that no longer holds stays in each later version. `noteHeaderSchema` and `noteStatementsSchema` parse a version, and the CHECKs stop a row with a bad shape. The class of a statement or a matter has no field. `seed-notes-committed.ts` writes the first Notes, and the memory page reads and writes them (section 5). `alfred.notes.find`, `get`, and `list` read them (`knowledge/note-reads.ts`). One rule selects the statements that hold for the list, the search, and the prompt: active, and not past the end. Each reader has a limit and gives the total (section 6.1). The front that a writer selects does not exist. The thread worker and the nightly pass do not exist. The lookout, the use count, and the check that a version keeps each id come with them. `user_facts` still holds claim rows. |
| Instructions in their own table | Settled | Built (2026-12-05) | Migration 0190 copied the rows with their ids. Migration 0191 deleted the `user_facts` copies, and a CHECK keeps the key out of `user_facts`. Every reader goes through `knowledge/standing-instructions.ts` and `knowledge/instructions-in-words.ts`. The memory page shows one entry for each Instruction, in the user's words and with its mailbox. Its forget retires every row of that Instruction. Edit stays in chat. |
| The evidence rule for a chat thread | Settled | Not built | The ADR-0130 amendment check finds an Instruction's words in a user turn. No check reads a thread for a statement. |
| The thread worker | Settled, but stopped (owner, 2027-01-01) | Not built | It has no first slice (section 13). The old chat extractor runs when its flag is on, and it discards its output (`chat/chat-memory-capture.ts`). The flag is off in prod. |
| The nightly pass | Settled (GPT-6.2 Sol at `high`) | Not built | Code Mode (ADR-0124) is built. The pass is not built, and no issue tracks it. A probe reached Sol through the gateway on 2026-12-03. |
| The default context: the user Note and the ranked list | Settled | Partly (2026-12-29) | The front of the user Note (section 6.1) is in the prompt of chat, a workflow, a sub-agent, and the briefing. Chat and a workflow freeze it for the run. The ranked list and the use log are not built. `read_user_context` stays until each of its parts has a replacement (run-surface.md decision 27). It returns `feature.*` flags as preferences (`knowledge/user-context.ts`). |
| The name lookup | Settled | Not built | Object state reads exact ids only. `selfIdentityGrounding` gives Alfred's hosts and repository (#1926). |
| Past chats and their recall | Settled | Built | Recall has no similarity floor (`chat/turn-context.ts`). Evals set it. |
| The link index | Settled (2026-12-07) | Partly (2026-12-29) | Migration 0209 adds `links`. Each end is a domain and a key. A null domain is the scope of the user: `self`, or `words:` and the words of the user. The source is one Note statement or one fact. The table is empty, because no writer gives a link. The checks on the source in section 6.2 come with that writer. ADR-0127 drops the empty `entity_edges`. |
| Remarks, lookouts, and the P.S. | Settled | Not built | Chat cannot read briefings today. |
| The deletes | Settled | Not built | ADR-0127 is not built. `entity_profiles` had about 296,000 rows on 2026-12-03. |
| The use log, the review script, the back-test | Settled | Not built | |

## 12. Not settled

- **The first slice of the writers.** The asked watch was the first slice, and it is gone (section 13). Which slice of the nightly pass comes first is open. What handles a correction from chat while the thread worker is stopped is open too. Today the user corrects a statement on the memory page.
- **What stays open after the Sol boundaries:** a wrong statement that the checker also accepts, an item that Sol dismisses in error, a link that a split by subject cuts, the words of a security remark, and a security notice that triage did not label.
- **When the nightly pass runs** in relation to the morning briefing, and whether the evening briefing gets a read-only match of the lookouts.
- **A review section on the memory page.** Chat explains and checks a conclusion on request (section 3.4). Which Notes to show together on the memory page remains open.
- **The reach of "forget" outside a statement.** Section 4.2 settles it for a statement in a Note. These parts are open:
  - the derived records, the embeddings, and the chat history that hold the same value;
  - an active run that holds the value outside its prompt (the residual risk in section 5);
  - a full matter Note;
  - what stops a new proposal of the value after `rejected_inferences` goes.
- **The rejected proposals.** Only `rejected_inferences` keeps them (section 5). They need a statement or a different home before step 8 deletes that table.
- **One attention budget** for remarks, the P.S., asks, and approvals. How it meets the cap of 3 remarks and the cap of 5 asks (ADR-0121) is open.
- **Sensitive matters,** for example health. The draft of consolidation.md §4.2 keeps a noticed sensitive remark out of the briefing. The owner did not decide it.
- **Where to keep a live read.** For a claim based on a verified pull, the cited fact must retain the source value and the time of the check. A link that only returns the latest value cannot explain an earlier answer. Whether the full result also belongs in `documents` remains open.
- **Body retention.** How long `documents.raw` keeps a body. The owner decided to add no expiry for now, and no second store (2026-11-15).
- **A message outside a turn.** It needs a push surface. Until it exists, remarks go to the briefing and to the next chat.
- **Parked: self-awareness.** Alfred knows its own code, its changes, and the direction of its improvement. Settle the tension with `docs/plans/runtime-capability-awareness-decision-map.md` first.

## 13. Order of work

The joined order of work, with the harness and the run surface, is in [harness.md §11](./harness.md#11-order-of-work) (2026-12-07). The steps below keep their order inside it.

**No asked watch, and the thread worker stops** (owner, 2027-01-01). This replaces "an asked transaction proves the loop first" (owner, 2026-11-30). The user asks a question, and Alfred checks the sources. Chat does this today with its reads, so it needs no stored matter and no writer.

- **The test** (2027-01-01). Seven questions of this type ran on a copy of the local database with live Gmail. All seven answers were useful, and none was a false "yes". One answer called a processed refund "initiated".
- **The thread worker has no first slice.** It stops until the owner gives it a use. Production had 40 user messages in chat in total, and the last one was of 2026-11-23.
- **The rules for evidence stay.** A passed date or silence does not close a matter. Positive credit or delivery evidence closes it. A retry and a concurrent capture make one matter. The A56 trail stays the security fixture of the nightly pass.

1. This page and ADR-0137.
2. The `instructions` table. Move the standing instructions, and give every reader one door to them. Built on 2026-12-05.
3. The `notes` table, after the demo table and the `/notes` page go. Seed the first Notes from the rows that the user said or confirmed. The `links` table (section 6.2) comes with it, because its rows cite Note statements or provider facts. The tables and the seed script were built on 2026-12-29.
4. The readers: the user Note in the cached prompt, the ranked list, the name lookup, and Code Mode search over Notes. The user Note and the search were built on 2026-12-29. `alfred.record.find` still reads `memory_chunks`, so that read is open.
   - **The memory page reads and writes Notes, with the pin** (owner, 2026-12-30; built 2027-01-01). The user sees and corrects what the model reads. The pin exists before the thread worker fills a Note.
5. Stopped (owner, 2027-01-01): the thread worker on Haiku 5.5, with the cited-write eval as its gate.
6. The nightly pass on GPT-6.2 Sol, with the boundaries of section 5.2, the back-test, the omission cases, and the A56 fixture as gates.
7. Remarks, lookouts, and the P.S. in the briefing and the next chat.
8. The deletes, with the page snapshots first (section 9): the extraction cron, the old chat capture, `user_facts`, `memory_chunks`, `rejected_inferences`, and the ADR-0127 tables.
