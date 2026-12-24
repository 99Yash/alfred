---
status: proposed
---
# ADR-0142 — A briefing loop carries the cause facts of the documents that point at it

**Status.** Proposed. The owner settled the direction on 2026-12-22, in the session that produced SM-47: a briefing states impact in terms of the associated events, and the associated events go in as facts at gather, not as a prompt rule alone. The owner also settled the tone direction (chattier) the same day; the tone rewrite is a separate change to `packages/assistant/src/briefings/agent/prompt.ts` with its own eval cases, and this ADR does not cover it.

## Why

- **The composer receives verdicts without their facts.** A failed deploy reaches the compose seed as one activity title (`Railway deployment failed: <service> (<environment>)`) and a loop with a state verdict. The error text, the failing step, and the commit exist only inside the pointing mail's body. The composer can open mails with `alfred.record.get`, but the gather gives it no reason to know which mail carries the cause.
- **The association data already exists.** `verifyLoops` (`packages/assistant/src/knowledge/loops.ts`) groups the mails of a day by thing key, and each `BriefingLoop` carries `documentIds` back to the mails that point at the thing (`packages/contracts/src/briefing.ts`). The composer sees the association only as a count of document ids.
- **The reader exists.** The mail-facts reader (`packages/assistant/src/knowledge/mail-facts.ts`, settled in `docs/theory/triage.md` § The mail facts) reads one stored Gmail document from `documents.raw` into `MailFacts`, with a body cap of 6 000 characters. `loadMailFacts(userId, documentIds)` is a batched loader.
- **The owner's correction.** "Briefings need to see impact in terms of the associated events. Shoving production deployment failing in without the associated errors makes no sense" (2026-12-22). One correction is a rule for the whole briefing area (§2 principle 1 of `docs/theory/README.md`).

## Words

- A **cause fact** is a bounded excerpt of a stored document that points at a loop's thing, in the source's own words.
- A **cause block** is the set of cause facts that one loop carries: the subject, the arrival time, and the excerpt of each pointing document, newest first.
- The **excerpt** is the first 800 characters of the mail-facts body of one document, code-truncated with the reader's own marker.
- The **pointing document** is one document id in `BriefingLoop.documentIds`.

## Decisions

### 1. The cause facts are the stored mail facts of the loop's pointing documents

At gather, after `verifyLoops` returns the loops, gather calls `loadMailFacts` once for the document ids of all surfaceable loops and attaches a cause block to each loop. The excerpt stays in the source's own words: code does not pick the "error lines" (principle 4). The model judges the cause and states the impact.

Basis: owner decision 2026-12-22; principle 3 (reuse the settled reader, no new parser); principle 4.

### 2. Code guarantees only bounds

Per loop, the cause block holds at most 3 pointing documents, newest by arrival first. Each cause fact carries the subject, the arrival local time, and the excerpt. The excerpt is the first 800 characters of the reader's body, and the reader's truncation marker stays. The full mail remains openable with `alfred.record.get`; the composer's tool set does not change.

Basis: agent decision (principle 6: the job needs a bound, the value is judgement; principle 7: no new tool, no new workflow definition version).

### 3. Only surfaceable loops carry cause facts

A loop whose verdict is `open` or `unverified` and that the briefing can surface carries a cause block. A closed loop gets none. The gather provenance records, per loop, whether a cause block attached, so a briefing that names a failure without a cause shows the absence in the stored proof.

Basis: agent decision (principle 7). A closed loop is dropped or silent today; facts for it would be read and never shown.

### 4. The compose prompt states impact from the cause facts, in one line, and the fault is an eval case

The compose instruction gains one line: when a loop carries cause facts, name the service, the failing step, and what changed, from those facts; when it carries none, say so or open the mail. This is the one prompt change. The fault ("the briefing states a failure and names no cause while a cause block was present") becomes an eval case in the briefing eval suite (ADR-0133).

Basis: principle 1 (a fix that only adds a rule is a warning — here the rule rides the facts, and the fault gets an eval gate).

### 5. The cause block rides `list_loops`

`BriefingLoop` gains an optional `cause` field. The composer's `list_loops` tool already returns the gathered loops, so the facts reach the model through the existing read. No new tool, no new seed part, no workflow definition version bump.

Basis: agent decision (principle 7).

## Across sources

| Source class | Example | What this ADR gives |
| --- | --- | --- |
| Mail | A `deploy-production` failure mail from GitHub Notifications. | The loop for its thing carries the subject and an 800-character excerpt of the failure text. The composer names the failing step and the commit. |
| Event or API, with webhooks | A GitHub check-suite failure that arrives only as a webhook, with no mail in the window. | The loop carries the state facts but no cause block. Not settled item 1 covers it. |
| Built-in MCP | A Railway deployment that fails with no failure mail. | The verified pull folds the status facts into the loop. No pointing document exists, so no cause block. The briefing may then state the failure with the provider state only. |
| Custom MCP | A self-hosted tracker whose thing a mail points at. | The mail's excerpt rides the loop. The server's own error output is not read for cause facts (Not settled item 2). |
| Chat | The user says "that deploy failed because of the migration". | The user's word closes or shapes a loop (ADR-0122 decision 3c). It is not a cause fact of this ADR; a matter note may point at documents later. |
| Local file | A log file the user uploads. | No loops point at files today; the shape adds nothing. |

## Rejected alternatives

- **The composer opens each pointing mail at compose time.** The tools already allow it, and the briefings still stated failures without causes. It costs compose steps for a job that gather can do once, and the owner rejected it on 2026-12-22.
- **Code extracts the error lines with a pattern.** A code verdict replaces the judge (principle 4), and the third failed pattern is the triage trap again (principle 1). The excerpt keeps the source's words and the bound.
- **Attach the whole `MailFacts` of each pointing document.** Up to 6 000 characters per document, 20 documents per loop. The seed grows past its job (principle 7).

## Not settled

1. **Cause facts for a thing with no pointing document.** A Railway deploy that fails with no failure mail in the window has no excerpt to attach. A live error-log read is deferred. Trigger to build it: two briefings state a failure whose loop carries no cause block and no pointing document.
2. **Whether the day-shape CI line resolves its missing workflow name from cause blocks.** The seed line says "the lines do not say which workflow it was. Take that from the failure mail." Decide when the tone rewrite runs the evals.
3. **The untrusted-text envelope for the excerpt.** The excerpt is outside text in the compose seed. The prompt site must follow `docs/theory/untrusted-text.md` (one escaped `<untrusted>` element). Confirm the site's entry on that page's list before slice 2 builds.

## Residual risk

- **The excerpt can miss the cause.** An error past the first 800 characters is not in the seed. The composer holds the mail id and can open the mail; the briefings that do not are the eval case of decision 4.
- **A non-mail pointing document reads empty.** `loadMailFacts` reads Gmail documents only. A loop that points only at a non-mail document carries no cause block, and the briefing must not claim a cause.
- **The excerpt can carry steering text.** The body is vendor or sender text. The untrusted-text envelope (Not settled item 3) is the guard, and the model reads the excerpt as evidence, not as instruction.

## Implementation slices

1. **Contract.** `BriefingLoop.cause` (optional, bounded) in `packages/contracts/src/briefing.ts`, with the caps of decision 2.
2. **Gather.** The batched `loadMailFacts` call, the attachment, the provenance, and the seed budget accounting, in `packages/assistant/src/briefings/`.
3. **Compose.** The one prompt line in `packages/assistant/src/briefings/agent/prompt.ts` and the eval case in the briefing eval suite.
