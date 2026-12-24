---
status: accepted
---
# ADR-0140 — One change chain records each version, its base, and its actor

**Status.** Accepted; not built. The owner confirmed the decisions on 2026-12-09. A research pass gives the substrate choice, the data model, the cost figures, and the failure table. Production systems prove the shape; section Alternatives names them.

Amends:

- [ADR-0115](./ADR-0115-every-state-change-names-its-actor-and-authority.md) (an observed change adds `third_party` and `unknown`; a write record keeps `user`, `agent`, and `system`).
- [ADR-0116](./ADR-0116-code-mode-writes-are-host-calls-under-adr-0115-attribution.md) (each write names a base version; code checks the base; a stale base fails the write).
- [ADR-0118](./ADR-0118-alfred-keeps-one-activity-record-across-every-source.md) decisions 1 and 3. Each source ingests activity by default. A mutable body stays live. Each connection carries a source declaration. A state-watch poll covers a target with no event feed.
- [ADR-0130](./ADR-0130-chat-reads-ask-only-for-secrets-with-one-size-rule-and-discovery-in-the-sandbox.md) amendment (g) (`artifact_versions` becomes a read view over the chain; a turn context keeps the same reference).
- [ADR-0139](./ADR-0139-the-unit-is-the-ask-and-evidence-joins-it-by-a-ladder.md) decision 2 steps 0, 2, and 3, and decision 9. Step 0 reads the proof of origin from the source declaration. Step 2 blocks on the party or the thing, and a merchant is one kind of party. The judge also sees the bounded subgraph that stated links give from the keys of the ask (decisions 9 and 11 here).

Keeps: [ADR-0104](./ADR-0104-drive-is-a-live-context-search-source-not-an-ingestion-lane.md), [ADR-0115](./ADR-0115-every-state-change-names-its-actor-and-authority.md) rules 1 to 5 for a write, [ADR-0117](./ADR-0117-the-briefing-states-what-it-cannot-see-and-what-touches-the-user.md), and [ADR-0122](./ADR-0122-sources-state-facts-and-pointers-and-a-loop-carries-its-proof.md) decisions 2, 3b, and 3c. Keeps also [ADR-0048](./ADR-0048-briefing-v3-open-loop-unit-discretionary.md) (absence never closes) and [ADR-0067](./ADR-0067-multi-source-user-model-substrate-an-event.md) (an append-only log is the system of record). The line in [stores.md](../theory/stores.md) for document bodies stays. This ADR adds one exception for change bodies.

A later slice applies the text amendments to ADR-0115, ADR-0116, ADR-0118, and ADR-0139. This ADR adds one term to `CONTEXT.md`.

## Why

- Most providers keep no history for a change. A config value, a dashboard, a label, and a local file with no git have no recorder. Alfred is the only recorder for these changes.
- `action_stagings` keeps the call, the input, and the result in `packages/db/src/schema/action-policies.ts`. It keeps no state before the call and no state after the call.
- `artifact_versions` copies `content` for each version in `packages/db/src/schema/artifacts.ts`. It carries no actor.
- A per-user credential makes a provider report the owner as the author. The report stays wrong when Alfred acted with that credential.
- Code lists reducers for five sources in `packages/contracts/src/user-model.ts`: `user`, `alfred_chat`, `gmail`, `google_account`, and `github`.
- A stored copy of a file that the owner edits goes stale. A copy also keeps a revoked share as evidence (ADR-0104).

## Words

- A **target** is one thing with versions: one file, one artifact, or one config object.
- A **change** is one version step of one target.
- A **snapshot** is the body of a target at one version.
- A **content-addressed body** is a snapshot that Alfred stores under the SHA-256 hash of its bytes.
- A **hash chain** is a list. Each row holds the hash of the row before it.
- A **bucket lock** refuses overwrite and delete in an R2 prefix for a set period.
- **Blame** is a derived answer. A reader derives the last change for each line or field.
- An **observed change** is a change that Alfred did not write. Alfred learns of it from an event or a poll.

## Decisions

### 1. Postgres holds the chain. Git does not.

Alfred stores changes in Postgres tables with content-addressed bodies and one hash chain for each user.

- Alfred stores a body of 256 KB at most in Postgres.
- Alfred stores a larger body in R2 under the same hash key.
- Alfred stores the hash and the size only for a body over 25 MB. The value is `none`.
- Alfred writes the chain head hash to a locked R2 prefix one time each day.
- A later slice can add a one-way git export for a reader that wants a repo. The tables stay the system of record.

MediaWiki proves the body shape. One `content` row holds a hash, a size, and a pointer to a body in the database or in external storage ([Manual:content table](https://www.mediawiki.org/wiki/Manual:Content_table)). SQL Server ledger proves the hash chain in a relational database. The digest goes to immutable storage outside the database ([Ledger overview](https://learn.microsoft.com/en-us/sql/relational-databases/security/ledger/ledger-overview)). Trillian proves a verifiable log on a relational store ([Trillian storage](https://google.github.io/trillian/storage/)). Noah moved a money ledger from QLDB to Postgres with append-only history and guards against update and delete ([Noah blog](https://noah.com/blog/zero-downtime-migration-of-noahs-internal-ledger)).

Alfred already runs three parts of this shape. The indexes `observations_no_fork_idx` and `observations_single_root_idx` live in `packages/db/src/schema/user-model.ts`. The function `artifactReplacementMatchesBase` lives in `packages/assistant/src/artifacts/content-hash.ts`. The hash function `sha256Canonical` lives in `packages/db/src/hash.ts`.

### 2. One row records each change

```text
change_targets
  id, user_id
  kind            artifact | file | external_config
  provider, mcp_server_id, account_id
  key             file: <workspaceId>:<posix path>
                  external: the ThingRef key in integration_objects
  content_type    text | json | binary
  redaction_profile

change_blobs
  user_id, hash           PRIMARY KEY (user_id, hash)
  size_bytes
  storage       pg | r2 | none
  body          bytea NULL, set when storage = pg
  purged_at     NULL

changes
  user_id, seq            PRIMARY KEY (user_id, seq), no gaps
  id
  target_id, target_seq   UNIQUE (target_id, target_seq)
  base_change_id          NULL for the root change
  before_hash, after_hash NULL after_hash means deleted or not known
  origin          alfred_write | observed
  actor           user | agent | system | third_party | unknown
  authority, authority_ref, cause
  run_id, tool_call_id, staging_id
  observation_id          NULL
  verification    transaction | read_back | asserted | observed
  changed_paths, redacted_paths
  occurred_at, recorded_at
  idempotency_key         UNIQUE (user_id, idempotency_key)
  prev_hash, change_hash

chain_heads
  user_id PRIMARY KEY, seq, change_hash, anchored_seq
```

Rules for the tables:

- A trigger blocks UPDATE and DELETE on `changes`.
- Code permits one update on `change_blobs`: set `body` to NULL and set `purged_at`.
- An index permits one successor for each base change. One root change exists for each target.
- `change_hash` covers each column except `change_hash`. It covers the body hashes, not the bodies. Alfred computes it with `sha256Canonical`.
- `run_id`, `tool_call_id`, and `staging_id` are plain text with no foreign key. A foreign key can rewrite the row. A rewrite breaks the hash.

### 3. Two origins. Five actor values.

| Origin | Actor values | Authority |
| --- | --- | --- |
| `alfred_write` | `user`, `agent`, `system` | A full ADR-0115 record |
| `observed` | `user`, `third_party`, `unknown` | No authority |

- An `alfred_write` row requires a full ADR-0115 record. Code rejects a row with no authority.
- An `observed` row carries no authority. The actor can stay `unknown`.
- Code never derives `user` from a provider author field alone. Code never derives `user` from the owner's credential alone.

Code resolves the actor for an observed change in this order:

1. A run wrote the object in the window: actor `agent`, with `runId` and `authority`.
2. The source declaration names a field that separates the owner's own hand from an app on the owner's credential, and that field names the owner: actor `user`.
3. The account names a known person other than the owner: actor `third_party`, with that person.
4. Each other case: actor `unknown`.

The owner's credential is not the owner's hand. A coding agent, a CI job, a mail filter, a sync tool, or another client can act with that credential. A provider then reports the owner as the author. Without a declared field that separates these cases, the actor stays `unknown` (owner, 2026-12-09: "unknown unless the source is Alfred or someone we know of").

A provider event can match an `alfred_write` row by object and time. A reader labels the event as the echo of Alfred's write. The reader never labels it as a user act. A shared account is not an actor. It needs a named person in the payload, or the actor is `unknown`. An authority of `user_request` does not make the actor `user`. The user asked. Alfred acted. Both facts stay.

### 4. Attribution belongs to the change

- Each version has one actor.
- A reader derives blame from two versions in a row.
- Line blame is a best estimate. A diff can take two forms for one edit.
- Field blame on keyed JSON is exact. A reader takes the last change with the path in `changed_paths`.

One file is one target. One host call that writes N files gives N rows with one `tool_call_id`. A rename is a delete row and a create row. For a file that Alfred owns, the head body is the file. Alfred keeps no second copy.

A non-file body is canonical JSON. Each scalar value has a JSON Pointer path (RFC 6901). Code compares an array with an `id` in each element by `id`. Code treats each other array as one unit.

### 5. Each write names its base

Each write names a base change. Code checks the base against the target head. A stale base fails with `stale_base`. Code never merges two writes to one target.

A target that Alfred owns takes one transaction:

1. Alfred canonicalizes the new body. He redacts it and hashes it.
2. The writer locks the chain head row for the user.
3. Code compares the target head with the base. A mismatch fails.
4. Code stops with no row when `after_hash` equals the head hash.
5. Code inserts the body.
6. Code inserts the change row. Code updates the head. Commit ends the transaction.

An external target takes a longer path:

1. Dispatch writes the `action_stagings` row. The row records the intent.
2. Alfred reads the provider state. He redacts it and hashes it.
3. A hash that differs from the head writes an `observed` change. The write then fails with `stale_base`.
4. Code sets `dispatch_claimed_at` on the row.
5. Alfred calls the provider. He sends `If-Match` if the provider accepts it.
6. Alfred reads the provider state back.
7. One transaction inserts the body, the change row, and the outcome.

A reverse is a new write with the head as its base. Code permits the reverse for one path only when the head still holds the value that the reversed change wrote at that path.

### 6. Each source ingests activity. A mutable body stays live.

ADR-0118 decision 3 changes its default. Each source ingests activity. Alfred ingests a created event, an edited event, a shared event, and a permission change event for a file. He reads the body live when a reader needs the text. ADR-0104 stays in force for the body.

Each connection carries one source declaration. The declaration holds:

| Field | Values |
| --- | --- |
| Mechanism | `push`, `poll` with a cursor, `snapshot`, `state_watch` |
| Proof of origin | How code proves that a receipt came from this source: a mail authentication result with a tie, a webhook signature over the raw body, a read with Alfred's own credential, or the user's word in chat |
| Actor mapping | The field that names the person, the field that separates the owner's own hand from an app on the owner's credential, and the meaning of each field |
| Body rule | `mutable` or `fixed` |
| Link fields | The fields that name a thing in a stated link |
| Read-back | `read_back` or `asserted` for a write tool |
| Interval and bound | A poll interval, and a first-read bound in days |

The declaration comes from three origins, in this order: the provider surface, the owner review at connect, and observed evidence. Code pins the declaration to the descriptor hash and the policy revision. A changed descriptor reopens the declaration. Code reads the declaration. It does not branch on the slug for an actor rule, a body rule, or a link rule.

A declaration that code cannot find fails closed. Code writes no `user` actor. Code stores no mutable body. Step 0 of the ladder gives tier D (decision 11). Coverage reports `no_record` for the source (ADR-0117, ADR-0118).

When an actor mapping is absent or ambiguous, Alfred researches the provider. He reads the audit log, the version history, the blame view, or the provider docs. He records the finding as a claim with a cite (ADR-0122). A research result with no cite leaves the actor at `unknown`. A local vault gives a file time, not an author. The record can state the change time. It cannot state that the user made the edit.

A source with no event feed gets a state-watch poll. Alfred reads the target at the declared interval. He compares the hash. A difference writes an `observed` change. No model call takes part. The interval and the first-read bound come from production data. This ADR sets no global number. A target with no feed and no poll gives a detection time with no bound. Coverage states that limit.

**Read state comes from the source (owner decision, 2026-12-14, principle 8).** The provider reports an item as marked read or unread. Gmail reports this for each message. Use the latest source evidence that covers the item. If the evidence cannot support a current value, read state is `unknown`. A stored arrival value describes the item at arrival. Attribute the change by decision 3. A Gmail label change with no proof of the actor has actor `unknown`.

Use read state only to adjust the wording when Alfred reports an ask. When the item is marked read, Alfred can soften the wording. A claim that the owner saw the item needs separate evidence. Keep any action that current evidence supports. Closing an ask requires evidence about the action itself (decision 11).

**The Record keeps observations. State gives the current value.** Keep the arrival snapshot, later provider changes, and recovery snapshots as observations of the item. Current read state is rebuildable State ([memory.md §2](../theory/memory.md#2-the-words)). Each observation identifies the item in its source account. For Gmail that key is the message in the mailbox. Use source order when the source supplies it. A retry of an observation leaves the result the same.

**A gap limits what the reader can say.** If a gap could hide a change to an item's read state, the value is `unknown` until a provider read of that item or a later event establishes the value again. Resuming a cursor covers subsequent changes. A recovery snapshot establishes the state at the read and leaves the missing history marked as a gap. Gmail can read label snapshots for the messages in scope and resume polling from a valid history ID. [Gmail sync guide](https://developers.google.com/workspace/gmail/api/guides/sync).

**The gate checks the state and the wording.** The State fold keeps two messages in one thread independent. It gives the same result after replay, uses the latest provider observation, and keeps an item `unknown` across an unrepaired gap. In the private `briefing-gmail-read-state` eval, the arrival snapshot says unread and the composer gets the state at briefing time. In one case the provider marks the message read before the briefing. In the other case a gap leaves the current value unknown. In both cases the briefing keeps the real ask. Any statement about read state matches the current evidence. A claim that the owner saw the message needs separate evidence. The `briefing-railway-evidence` replay checks that the composer can correct an earlier action while keeping a separate real ask ([harness.md §1](../theory/harness.md#1-the-job)).

A late integration joins old things with a map at read time. It uses a key alias and one run at connect, with no sweep (ADR-0122 decisions 3b and 3c). The connect run:

1. Reads a snapshot from the new source, within the declared bound.
2. Resolves the other end of each stated link by exact key.
3. Writes one link row for each stated link.
4. Marks each ask at an end of a new link for one new walk.

A marker keyed by connection id, descriptor hash, and a first-sync marker makes the run idempotent. A credential repair does not replay the run. A reconnect resumes from the marker. Alfred does not rescan old sources. He does not re-embed old rows.

### 7. Verification has four values

| Value | Meaning | `after_hash` |
| --- | --- | --- |
| `transaction` | Alfred owns the target. One transaction writes the change. | Set |
| `read_back` | Alfred read the external state after the call. | Set |
| `asserted` | The tool has no read-back. Code trusts the result. | NULL |
| `observed` | Alfred did not write the change. | Set, or NULL |

Each write tool declares its value in the registry. A tool with `asserted` is never autonomous. The card label states `not verified`. A write with no before-snapshot is `asserted` and reversible on no path.

A crash between the provider call and the commit leaves a claimed row with no result. A reconciler reads the provider state. State equal to the before-hash means the write did not apply. Different state writes an `observed` change with actor `unknown` and the `staging_id`. The reconciler never writes actor `user` for such a change.

### 8. Secrets never enter the chain in raw form

- Alfred redacts a body before he hashes it and before he stores it. The raw value reaches no table.
- Each `redaction_profile` is a closed list of secret paths in code for one target kind.
- A second fence checks key names and value shapes in code. Key names: `secret`, `token`, `password`, `api_key`, `authorization`, `private_key`. Value shapes: PEM headers, JWTs, and known key prefixes.
- A redacted value becomes an HMAC marker with a key id. Two versions still compare as changed or unchanged. A reader cannot guess a short secret from the marker.
- A redacted field cannot be reversed. The UI states that limit.
- A secret that passes both fences triggers a purge. Code sets `body` to NULL and sets `purged_at`. The chain still verifies. Each hash covers body hashes, not bodies.

### 9. Retrieval order: keys, links, search

Code joins evidence in this order:

1. An exact key (ADR-0139 decision 2 step 1).
2. A stated link from a provider fact (ADR-0122 decision 2).
3. A scoped search, only when no key and no link joins the evidence.

A search returns candidates. It never proves a close. Code checks each cite, the tier, and the absence rule (ADR-0139 decision 2 step 3). A scoped search can add a candidate to the step 2 block. It cannot raise the tier. Alfred runs no new vector store for this design. The Voyage embeddings for documents and chat stay as they are. Alfred adds event embeddings only after a measured miss rate justifies the cost.

ADR-0139 decision 2 step 3 gains one input. The judge also sees the bounded subgraph that stated links give from the keys of the ask. The subgraph holds a ref, a kind, a state, a title, and an edge for each node. Full bodies go to the nodes that the judge needs.

The walk follows a stated link to one named thing. It does not expand a container into each member, unless the ask names that set. A visited set stops a cycle. A depth cap and a node cap bound the walk. A later slice sets the cap numbers from production traces. The relation name on a link is a label from a provider fact. It is not a kind of integration. No hierarchy and no list by integration governs the walk.

A timeline reader merges `changes` and `observations` by `occurred_at`. Alfred writes no activity row for his own write. `seq` gives the order in the chain. `occurred_at` gives the order of events across sources. `recorded_at` gives the time that Alfred learned of the change.

### 10. Typed tables stay. Artifact versions become a view.

This store holds bodies with no fixed shape: file text and provider JSON. Typed event tables stay for todos, triage tags, and standing instructions. ADR-0115 alternative (a) rejects one generic table for typed entities. It loses foreign keys and typed columns. This ADR keeps that rejection.

`artifact_versions` becomes a read view over `changes` and `change_blobs`. One row exists for each `(artifactId, rowVersion)`, as today. The view adds the actor. A turn context keeps the same reference (ADR-0130 amendment (g)).

### 11. The ladder reads the source, not the mail

ADR-0139 decision 2 wrote step 0 and step 2 for mail and payments. Its sample was 14 payment mails from three merchants. The two steps now read the source declaration (decision 6), so they apply to each source:

- **Step 0.** The tier comes from the proof of origin. Mail keeps the ADR-0139 rule: `dmarc=pass` is necessary, and a tie to the party must be older than the ask. A webhook needs a valid signature over the raw body. A poll or an MCP read needs Alfred's own credential for the account. A chat turn is the user's word (ADR-0139 decision 4). A source with no declared proof is tier D. Its evidence can be shown. It never closes an ask.
- **Step 2.** The block is the party or the thing. A party is the other side of the ask: a merchant, a person, a team, or a service. A thing is a target with a key: a PR, an issue, a deploy target, or a file. A merchant is one kind of party. The compared fields stay. An amount is a field only where the source states one.
- **ADR-0139 decision 9.** "A tie to the merchant" becomes "a tie to the party". Tier D stays: with no proof of origin, evidence never closes.

Code reads the declaration for both steps. It does not branch on the slug. A new MCP server gets the same ladder as Gmail on the day it connects.

## Across sources

| Source class | Example | What this ADR gives |
| --- | --- | --- |
| Mail | A dunning notice and its Stripe receipt. A GitHub notification mail. A Gmail message marked read. | A fixed body. The ingest writes the activity. Step 0 reads DMARC and a tie. Gmail supplies read state for each message. |
| Event or API | A GitHub webhook. A teammate edits a Linear issue. Alfred sets a Vercel env var. | A push or a poll with a cursor. The actor comes from the declared fields. An Alfred write is `read_back` or `asserted`. A notification API that reports read state supplies that state for the notification. |
| Unknown MCP | A Cloudflare MCP server with no event feed. | The declaration comes from the provider surface and the owner's review. A state-watch poll finds changes. Evidence is tier D until the declaration names a proof of origin. |
| Local file | A Code Mode file. An Obsidian vault. | One transaction for a file that Alfred owns. A vault gives a change time, and the actor stays `unknown`. |
| Chat | "I paid it." | The user's word closes the ask (ADR-0139 decision 4). |
| Owner's credential, other hand | Claude Code pushes with the owner's token. A Gmail filter adds a label. | Actor `unknown` unless a declared field shows the owner's own hand (decision 3). |

## Read and verify

- The state at time T for one target is the row with the highest `target_seq` at or before T. A reader takes the body at `after_hash`.
- A nightly job recomputes each `change_hash` from the last checkpoint. It compares the head with the locked R2 digest. It recomputes the hash of each new body.
- A writer with database access can rebuild the chain when no anchor exists. With the anchor, a rewrite of history before the last digest is visible.
- A restore takes the volume backup first. The reader then compares the head with the R2 digest.

## Cost

Prices read on 2026-12-09: Railway volume at 0.15 USD per GB-month. R2 at 0.015 USD per GB-month, with 10 GB and 1 million writes free each month. Row and index sizes are estimates, not measurements. Dedupe counts as zero, so body figures are an upper bound. The 2x TOAST compression figure is an assumption.

| Item | Low | Middle | High |
| --- | --- | --- | --- |
| Assumption | 200/day, 1 KB | 500/day, 4 KB | 1,000/day, 10 KB |
| Change rows each year | 73,000 | 182,500 | 365,000 |
| Row heap each year | 44 MB | 110 MB | 219 MB |
| Four indexes each year | 18 MB | 44 MB | 88 MB |
| Bodies after compression each year | 73 MB | 365 MB | 1.8 GB |
| Total each year | 0.14 GB | 0.52 GB | 2.1 GB |
| Added cost each month, end of year 1 | 0.02 USD | 0.08 USD | 0.32 USD |

R2 holds 365 digest writes each year plus rare large bodies. The free tier covers both. The added cost after one year is 0.02 to 0.32 USD each month. A 7 USD bill becomes at most about 7.3 USD.

## Failure modes

| Failure | Fence |
| --- | --- |
| A write stops between two stores | One transaction on the common path. For R2, Alfred puts the body first under the hash key. An orphan body harms no row. |
| A crash after the provider call | A reconciler reads the state. Different state writes `unknown` with the `staging_id`. |
| A stale base | The head check and the successor index refuse the write. |
| Clock skew | `seq` gives order under the row lock. `recorded_at` comes from the Postgres clock. The verifier flags a backward time. |
| No read-back from a provider | `verification` is `asserted`. `after_hash` is NULL. The card states `not verified`. |
| A secret in a snapshot | Two fences run before the hash. A purge sets `body` to NULL. |
| Chain corruption | The nightly verify finds it. A restore starts from the volume backup. |
| Index loss | Indexes rebuild from `changes`. |
| A huge binary | `storage` is `none` over 25 MB. A reverse is not available. |
| A retry | `idempotency_key` is unique. A retry returns the first row. |

## Alternatives

- **Git as the store.** Rejected. It needs a second store, so each write can stop between stores. One author string carries no `authority` and no `runId`. A secret purge breaks each later hash. GitHub recommends at most 6 pushes each minute. Railway allows one volume for each service.
- **Postgres plus a periodic git export as the store.** Rejected as the primary store. Two histories can disagree. Nothing reads the export today. A one-way export can come later for a reader that wants a repo.
- **Dolt.** Rejected. It is a second database server. Hosted Dolt starts at 50 USD each month.
- **lakeFS and immudb.** Rejected. Each is a second server with its own store.
- **Trillian.** Rejected. It is a gRPC service in Go with a signer. It is in maintenance mode.
- **TerminusDB and SQLite with Litestream.** Rejected. Each adds a second store with no gain over Postgres.
- **Deltas only.** Rejected. One bad delta breaks each later state. Snapshots of 1 to 10 KB are cheap.
- **A full Merkle tree.** Rejected. It gives short proofs to outside auditors. Alfred has no outside auditor. A chain verifies 365,000 rows in seconds.
- **Provider history as the rule.** Rejected. Most providers keep no history. A provider author field credits the owner for a write that Alfred made.
- **Search as the join proof.** Rejected. Search ranks candidates. It states no fact. A close needs a key, a link, or a cite that code checks.

## Not settled

The 2026-12-09 session asked how evidence from any source joins the correct ask. This ADR answers the actor, the version, and the ladder steps 0, 2, and 3. These parts of the question stay open:

- **Mirror receipts.** One event can reach Alfred two times: a GitHub webhook and the notification mail for the same PR, or a Vercel event and its mail. ADR-0122 decision 2 merges a fact for a thing with a key. No rule merges two activity rows. No rule names which receipt counts first. Agent recommendation, not decided: the direct receipt from the source ranks above the mail copy, and the mail copy attaches as a second receipt of the same row (ADR-0103).
- **Two asks for one obligation.** A Linear issue imported from a GitHub issue, or two mail threads for one bill, can open two asks. ADR-0139 has no merge when an ask opens. A stated link between the two things is a candidate for a merge. Not decided.
- **The owner's words outside chat.** "Done" in a Slack reply or in a Linear comment by the owner can end an ask. ADR-0139 decision 4 closes an ask on a chat reply only. Not decided.
- **Mail-state build.** The physical storage and the bound for a recovery read are open. Decision 6 gives the Record and State rule, the recovery rule, and the gate. The State fold needs its own fixtures for provider changes and recovery.
- **The tamper threat.** The hash chain and the R2 anchor detect a rewrite of history. Only the owner can write the database, so this ADR names no attacker. The owner's goal is to debug and verify what Alfred did. Versions, the base, and the actor meet that goal. Build step 4 stays last. The owner can drop the chain hash and the anchor before step 4 builds.

## Residual risk

- **A lost HMAC key breaks comparisons.** Old markers and new markers no longer compare. The `keyId` in each marker shows the key. Rotation needs a re-redaction plan.
- **Poll numbers are open.** A state-watch poll needs an interval and a first-read bound for each source. Production traces set the numbers. A target with no feed and no poll has no detection bound.
- **Read-back capability needs a survey.** Each write tool must declare a value. This ADR sets the declaration. It does not survey providers.
- **Code Mode has no durable file workspace today.** The `file` target defines one. A slice builds the workspace with the store.
- **`action_stagings.proposed_input` keeps raw input today.** A secret fence for that column is outside this ADR.
- **The Railway plan sets a volume limit.** The database was 1.2 GB on 2026-11-15. The high case adds 2.1 GB each year. The `storage` column lets old bodies move to R2 with no chain change.
- **Line blame can err.** A diff takes more than one form for one edit. Field blame on keyed JSON is exact. Line blame is an estimate.

## Build order

1. Tables, the writer for a target that Alfred owns, and the `artifact_versions` view.
2. The ADR-0115 actor values for observed changes, and the external write path with a read-back declaration.
3. The source declaration on each connection, the state-watch poll, and the connect run for a late integration.
4. The nightly verify, the R2 anchor, and the optional one-way git export. This step is optional (see Not settled, the tamper threat).
