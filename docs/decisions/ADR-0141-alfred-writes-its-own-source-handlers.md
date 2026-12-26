---
status: accepted
---
# ADR-0141 — Alfred writes its own source handlers, and each fact names its source, its receipt, and its handler version

**Status.** Accepted; slice 1 partly built (noted 2026-12-17), and the expand step of slice 2 built (2026-12-22). #2022 adds `source` and `mcp_server_id` to `integration_objects` (expand). #2025 adds the account columns and the CHECK that requires `source` (contract). #2026 adds `thingKey` (expand). Migration 0203 requires a key on every row except MCP health (contract). The owner chose the decisions in a design session on 2026-12-10. On 2026-12-11 the owner settled decision 7: a first version, and a repair that changes stored facts, need an activation card (principle 6). The other parts follow from older ADRs, or they are agent decisions about the mechanism (principle 6). Each such part names its basis. Issue #1996 is slice 1. **Amended 2026-12-11 (owner decision):** decision 9 now uses the class of the source that wrote a fact, not a declared domain, to decide who can set a state. The domains of decision 3 only route a read. Three parts are open (Not settled).

Amends:

- [ADR-0118](./ADR-0118-alfred-keeps-one-activity-record-across-every-source.md) decision 2. Each fact and each state row gets these fields: the source identity, the account, the receipt, the handler version, and the run.
- [ADR-0118](./ADR-0118-alfred-keeps-one-activity-record-across-every-source.md) decision 3. The owner no longer sets the route of a custom server at review. A custom `ingest` route by push becomes a generated webhook handler. A custom `ingest` route by poll becomes a generated poll program, not the reviewed health mapping. Decision 4 here selects push or poll.
- [ADR-0118](./ADR-0118-alfred-keeps-one-activity-record-across-every-source.md) decision 5 and its Preserved behavior. The rule "a custom row cannot override a built-in provider's verdict" becomes decision 9 here.
- [ADR-0122](./ADR-0122-sources-state-facts-and-pointers-and-a-loop-carries-its-proof.md) decision 2. Each `Fact` carries its source, its account, its receipt, its handler version, and its run. Facts are in order of the vendor's event time.
- [ADR-0122](./ADR-0122-sources-state-facts-and-pointers-and-a-loop-carries-its-proof.md) decisions 1 and 3c. The amendment also covers two later lines: the MCP row of "Where this touches the rest of the app", and the residual risk "The owner can confirm a wrong domain". A custom MCP server gets its first domain from its endpoint, and reads correct and extend its domains (decision 3). The owner does not confirm them. Decision 9 here replaces the Preserved behavior line "A custom MCP source cannot override the verdict of a built-in source".
- [ADR-0097](./ADR-0097-inbound-ingress-registry-one-descriptor-per-source.md) items 2 and 9. The raw tier is the receipt store for generated handlers. A poll output is a receipt too (decision 5). A generated source declares its signature scheme as data and writes no `verify` (decision 6). Items 1 to 3 stay for the built-in descriptors. They are closed at compile time. The descriptor of a generated source is data on its handler revision (decision 5).
- [ADR-0050](./ADR-0050-todos-persisted-open-loops-hybrid-authored-one.md) parked thread D4 ("a machine that builds machines"). This ADR un-parks D4 for ingestion only. D4 said that the owner approves the schema and the handler one time. Here, the owner approves a first version, and each repair that changes stored facts, on an activation card. The replay gate adds a proof in code (decision 7).

Keeps: [ADR-0140](./ADR-0140-one-change-chain-records-each-version.md) decision 6 (each source ingests activity by default, and each connection carries one source declaration). This ADR says who writes the capture code for a source with no built-in reducer. It fills fields of that declaration and adds no second declaration:

- The signature scheme of decision 6 is the value of the `Proof of origin` field.
- A poll program is the `poll` value of the `Mechanism` field. Its interval is the `Interval and bound` field.

Keeps: [ADR-0136](./ADR-0136-an-effect-past-the-turn-needs-the-owners-authority.md). A live handler is an effect past the turn, so the owner's approval on an activation card is its authority (decision 7).

## Why

- **Most sources have no capture.** The registry in `packages/contracts/src/integrations/registry.ts` gives each source a route. `ingest`: Gmail, GitHub, and Vercel. `live`: Drive. `tools_only`: Calendar, Docs, Sheets, Slides, Contacts, and each planned source (Linear, Slack, Notion, Railway, ClickUp, Sentry).
- **MCP has no standard "changes since T" tool.** A Code Mode program must ask each server in that server's own words.
- **A hand-written handler for each source does not scale.** The owner wants Alfred to know what happens across every integration, and a gap must be visible, never silent (owner, "record everything", 2026-11-01). The owner also named the goal "a machine that builds machines" (ADR-0050 parked thread D4).
- **Built-in ingest already handles a reopen.** `packages/assistant/src/connections/object-state/github-reducer.ts:155` maps `reopened` to `open`. `connections/activity/github-activity.ts:336` writes a row for it. A generated handler must do the same.
- **No fact or state row points back to its call.** `mcp_invocation` (`packages/db/src/schema/mcp.ts:383`) records `connection_id`, `catalog_revision_id`, `descriptor_hash`, and `args_hash`. No row of `integration_objects` or `observations` names it. No table has an `mcp_server_id` column. *Noted 2026-12-12: migration 0198 (#2022) adds `source` and `mcp_server_id` to `integration_objects`. Noted 2026-12-22: each fold writes a `fact` row, and `integration_objects.state_fact_id` names it (slice 2, expand).*
- **Part of the identity is in code.** `builtInProviderForEndpoint` (`packages/assistant/src/connections/mcp/built-ins.ts:330`) maps a known MCP endpoint to its registry slug. `SourceIdentity` is in `packages/contracts/src/source-identity.ts`. `ThingRef` and `thingKey` (ADR-0122 decision 3c) are in `packages/contracts/src/thing-key.ts` (noted 2026-12-12).
- **The raw tier keeps each verified delivery.** `event_receipts.raw_kind` stores a kind that code does not name (ADR-0097 item 9). The body is in the corpus document of the receipt, `documents.raw`, not in `event_receipts` (ADR-0097 item 8). Thus a handler can come after the receipts that it reads.

## Words

- **The agent** in this ADR is Alfred's model when it writes a handler, a poll program, or a signature scheme. A coding agent in a work session is not "the agent".
- A **receipt** is the stored record that a fact comes from. A webhook delivery and a poll output are `event_receipts` rows, with the body in `documents.raw`. A read when needed is an `mcp_invocation` row. A fact names its receipt in `Fact.evidence` (ADR-0122 decision 2).
- A **handler** is code that turns receipts from one source into facts. The agent writes it. It runs with no model call.
- A **webhook handler** is a handler for the deliveries of a source that offers webhooks.
- A **poll program** is a read-only Code Mode program. It reads one source at an interval and writes each new output as a receipt.
- A **handler version** is one immutable copy of a handler or a poll program. Its content hash names it. It is a revision, as in workflows.md §4.
- A **signature scheme** is a declared rule that core code uses to verify a webhook signature.
- The **replay gate** is a check in code. It runs a new handler version over the stored receipts before the owner sees its card.
- The **activation card** is the approval card of [ADR-0136](./ADR-0136-an-effect-past-the-turn-needs-the-owners-authority.md) on one exact revision (amendment 2026-12-05). A first version goes live only after the owner approves its card. A repair needs a card only in the cases of decision 7.
- A **declared domain** is a domain that a built-in source names on its registry entry. A **learned domain** is a domain that Alfred records from evidence.
- A **probe loop** stores the raw payloads of a source before a handler exists. The agent then writes the handler from the payloads that it saw.

## Decisions

### 1. Each fact records its source, its account, its receipt, its handler version, and its run

Each fact holds five provenance fields:

| Field | Value |
| --- | --- |
| Source | A `SourceIdentity` (ADR-0118 decision 2) |
| Account | The credential or the MCP connection that gave the receipt |
| Receipt | `Fact.evidence` (ADR-0122 decision 2): the receipt of "Words" |
| Handler version | The version that wrote the fact |
| Run | The run that executed the handler |

A generated handler writes its content hash. A hand-written reducer writes its name and its declared version constant, for example `GITHUB_ACTIVITY_REDUCER_VERSION`. Built-in workflows use the same pattern (`definitionVersion`).

The run field is an agent decision (principle 6). PROV-O records the activity that made an entity, and the run is that activity. A replay after a rollback then shows as a new run.

The state row in `integration_objects` names the fact that set its current state. Thus a reader can go from a state to its fact, from the fact to its receipt, and from the receipt to the handler version.

### 2. One vendor is one source

A known MCP server resolves to its registry slug (ADR-0118 decision 2). A Linear fact from the Linear MCP server has the source `linear`, not `mcp`. A webhook route and an MCP route of one vendor are one source. The account and the receipt tell the two routes apart.

### 3. A custom MCP server gets its domains from its endpoint, then from reads

*Amended 2026-12-11 (decision 9): these domains have no authority. They only tell which server to read for a key, and which server Code Mode discovery chooses.*

Alfred finds the domains of a custom server in this order:

1. **The endpoint.** A custom MCP server first gets the registrable domain of its endpoint.
2. **Reads.** Reads correct and extend its domains. Each learned domain is an observation with its receipt. Alfred learns a domain only from the identifier fields of the server's output, for example an `id`, a `url`, or a `key` field. It does not learn a domain from free text, because people write links in free text (agent decision, principle 6).
3. **No claim.** When no source claims a domain, the model chooses a server at runtime (Code Mode discovery, ADR-0130).
4. **No stored fact.** When no stored fact shows which server is the official one, Alfred may run a web search for the official server. The owner said: "if we dont store facts like these, at runtime we may do a web search to query which is legit or official" (2026-12-10). An example is two custom servers that claim one domain. The query names only public subjects ([outbound-data.md](../theory/outbound-data.md) rule 3). Alfred stores the result as an observation with the citations as its receipt.

A built-in declaration always wins over a web result.

Alfred does not ask the owner to confirm the domains of a custom server at connect. In the session, the owner chose the endpoint, the reads, and the runtime choice. The owner did not choose a confirmation at connect. This amends ADR-0122 decision 3c.

### 4. Capture: a webhook handler, or else a poll program

- When a source offers webhooks, the agent writes a webhook handler.
- When a source offers no webhooks, the agent writes a read-only Code Mode poll program. A server with no "since" filter needs a diff of two snapshots.
- When the vendor API cannot register a webhook, the source falls back to a poll program. The owner chose this over a registration by hand: "we can fall back to polling i guess" (2026-12-10).
- When a vendor signs no webhook, the source also gets a poll program (decision 6).

Both run as plain code. No model takes part in a run. The Code Mode sandbox runs both. The owner said: "code mode sandbox runs it, unless there's an issue" (2026-12-10). A separate runtime comes only if the sandbox cannot do the job, and that needs a new decision.

A handler is a pure function from one receipt to `Fact[]`. It gets no host functions: no network, no store, and no clock. A poll program reads through Code Mode, and only a poll program does. Each `said` value of a fact must equal the value at a JSON path that the handler declares in the receipt. Code checks this on each run and refuses a fact that fails it. Thus a closure that cites a fact cites the words of the source (ADR-0122 decision 3c, check 2). These rules are agent decisions (principle 6).

### 5. Push and pull share one path

A poll program writes each new output as a receipt, the same as a webhook delivery. The raw tier is the probe loop and the receipt store. A handler only turns receipts into facts.

The raw payload stays. Thus a new handler version can replay old receipts. The agent can write a handler from the receipts that it saw, not from a guess about the payload.

These rules for receipts are agent decisions (principle 6), unless an item names another basis:

- **Poll receipts.** A poll writes a receipt only when the content hash of its output differs from the hash of the last receipt of that program. Receipts stay, with no expiry (the owner's "record everything", 2026-11-01).
- **The ingress descriptor of a generated source.** ADR-0097 items 1 to 3 hold the source space, the route, and the required `dedup`, `resolveOwner`, `project`, and `describe` at compile time, for the built-in descriptors only. The descriptor of a generated source is data on its handler revision. Thus the activation card covers it. Slice 5 decides its exact shape.
- **Backfill.** When a version goes live, it runs over all the stored receipts of its source. Alfred reads no history past the bound of the connect run (ADR-0140 decision 6).
- **Rollback.** Each fact names its handler version (decision 1). A rollback runs the restored version over the receipts and replaces the facts of the bad version.

Facts go into one shared store, the fact rows of ADR-0122 decision 2. No source gets its own schema. The reference repository has one SQLite schema for each integration, and Alfred does not copy that.

### 6. Core code verifies each webhook signature from a declared scheme

The agent declares the signature scheme of a source as data, in the `Proof of origin` field of the source declaration (ADR-0140 decision 6). Example fields: the algorithm (HMAC-SHA256), the signature header, a timestamp header and its tolerance, and a secret reference.

- Core code holds a small closed set of schemes. Core code verifies each delivery.
- The closed set has no "none" scheme. A vendor that signs no delivery gets a poll program (decision 4).
- Standard Webhooks is the default scheme. A vendor with an unusual scheme needs one new scheme in core.
- The scheme is part of the handler revision. Thus the activation card pins it (decision 7).
- The secret never enters generated code or the model's context. When a vendor returns a secret at registration, the core registration code puts it into the credential vault. The model gets only the secret reference (ADR-0130). The handler sees only verified receipts.

These rules are agent decisions (principle 6). The rule about the model's context follows from ADR-0130.

### 7. A first version and a repair that changes stored facts need an activation card

The owner decided this on 2026-12-11 (principle 6: the owner decides what Alfred may do alone). The owner put the user experience first: a card comes only when the owner has a choice to make. A live handler changes the state after the thread ends, and its facts can close loops. That is an effect past the turn, so it needs the owner's authority ([ADR-0136](./ADR-0136-an-effect-past-the-turn-needs-the-owners-authority.md)). Alfred uses the existing primitive: the activation card on the exact revision (ADR-0136 amendment 2026-12-05). A workflow does the same: "a compiled revision gets a fresh approval card" (workflows.md).

Each handler version and each poll program version is an immutable revision. Its content hash pins it. It uses the revision model of the workflows (workflows.md §4, #2000 and #2001). A rollback to an earlier version is possible.

**The replay gate runs first.** A version that fails the gate gets no card. The gate is an agent decision (principle 6):

- **A first version** must handle each stored receipt of its source with no error. Each fact must parse as a `Fact`, and each `said` value must pass the JSON-path check of decision 4.
- **A fix** must do the same. The gate also lists each fact that changes for the receipts that the previous version handled. The card shows this list. The owner sees each change, so a fix can change a fact that the previous version had wrong.

**The card.** It shows these items for one exact revision:

- the source and the mechanism (webhook or poll)
- the high-risk tools that a poll program uses, each with its descriptor hash (ADR-0136 amendment 2026-12-05)
- the signature scheme (decision 6)
- the replay-gate result: the count of receipts, the facts of a first version, or the changed facts of a fix

The model writes one line for each item: what it does, and why. Code supplies the facts. Webhook registration is an outward write, and it goes on the same card. The owner approves the registration and the version with one approval.

**When a repair needs a card.** A repair goes live with no card when all of these are true:

- The replay gate shows no changed fact for the stored receipts.
- The repair uses the same high-risk tools, with the same descriptor hashes, as the approved version.
- The repair uses the same signature scheme and the same webhook registration.

Otherwise the repair gets a card. A repair with no card is still an immutable revision with its content hash. The connection status shows the active version, and a rollback is possible.

**After approval.** The approval applies only to that revision, and to each repair that goes live with no card after it. A changed descriptor ends the approval for that tool (ADR-0136 amendment 2026-12-05). The poll program then stops, and a new card asks.

The model writes the first version and each repair. The model reads receipts from outside, so each receipt goes into its prompt in one escaped `<untrusted>` element ([untrusted-text.md](../theory/untrusted-text.md)).

**Budget.** These model calls share one daily budget for each user: $1 a day. The owner gave a range: "$.5-1/day/user" (2026-12-10). The agent chose the top of the range, because quality comes first. The run budget of [harness.md](../theory/harness.md) decision 17 still caps each run. When a day goes over the budget:

- The active version stays live.
- Failed receipts wait.
- The failure shows in "Needs attention" (decision 10).
- The repair continues the next day.

**Repair.** A receipt that the active version fails starts a repair. After 2 failed tries for one failure, "Needs attention" asks the owner. The budget, the over-budget rule, and the repair rule are agent decisions (principle 6).

### 8. Facts are in order of the vendor's event time

The projection orders facts by the vendor's event time, not by the arrival time. A close and then a reopen give the correct state when the deliveries arrive in the opposite order.

A fact with no event time uses its `observedAt`, for example a poll read. When two facts have one time, the newer read wins, and the receipt sequence breaks a tie. This rule is an agent decision (principle 6).

**Which time applies** (2026-12-25, owner direction on evidence and freshness, mechanism under principle 6). Apply decision 9 first. A recent pointer can start a check. Only an authorized fact can set state.

- Use a source timestamp as `eventTime` only for the event it dates. A deployment's creation time can order attempts for a target. It cannot date a change from building to failed.
- If the source gives the current status without a time for that change, keep the change time unknown. Use `observedAt` for ordering that observation and for the last successful check. For a read this is the start of the original request. A retry of the same receipt, a cached result or a replay adds no freshness.
- A deploy target keeps the creation time and the ID of its deployment together, apart from the event time. A deployment that was created later replaces an earlier one, and a late read of the earlier one does not win. For one deployment, `observedAt` gives the order. If one of the two creation times is unknown, `observedAt` gives the order.
- That rule compares two deployments. For three or more, it can give a cycle when one creation time is unknown. Thus a projection over a whole family uses one total order. First come the deployments that a known later one superseded, in the order of creation. Then come the newest known deployment and each deployment with no known creation time, in the order of `observedAt`. The live store compares only with the state that it holds, so a late arrival can give a different result. The replay reports that as `event_time_order`.
- A fact from before `attempt_created` holds the creation time as its `eventTime`. Two such facts keep the earlier rule. Against a fact with `attempt_created`, that time does not apply, because a merge can keep it from an earlier deployment. Then `observedAt` gives the order.
- Keep the last successful check separate from the event time even when both are known. A later confirmation of the same state advances the check time. A failed check advances neither time.

For example, GitHub relays an alert at 10:03. At 10:05 Vercel reports a failed deployment created at 10:00. Alfred can say “Vercel showed it as failed when I checked at 10:05. I don't know when it failed.” If a later check succeeds, its result answers the current question. The earlier fact still explains what Alfred said at 10:05 ([harness decision 31](../theory/harness.md#36-the-run-record-and-the-budget)).

### 9. The class of the source that wrote a fact decides what the fact can do, and no domain test decides it for a connection

*Amended 2026-12-11 (owner decision).* The first text of this decision gave a built-in source the domains that it declares. A declared domain list is a list of scopes in code, and principle 8 forbids it: "Code reads what a source declares about itself. It does not branch on the slug, and it keeps no list of integrations or their scopes." Principle 4 keeps only guarantees in code.

This decision follows the ADR-0122 amendment of 2026-12-04, item 2. Check 1 (who may close) is a code check only for a writer that can prove its origin. Checks 2 and 3 apply to every source.

The class is on the fact: its `SourceIdentity` (decision 1). Code compares the fact with the connection that wrote it.

| Source class | The proof | What the fact can do |
| --- | --- | --- |
| A built-in connection | Its credential: a signed webhook, a poll with its token, or a Code Mode read with its token. The key comes from an identifier field of its own receipt. | Set the state of that key |
| A relayed event | The credential of the relay only. The key is in a field that the relay does not own, for example `client_payload` of a GitHub `repository_dispatch`. | Give a pointer. The pointer can start a read through the credential of the source that owns the thing. |
| Mail | `dmarc=pass`, and the From domain is a domain of the source (ADR-0122 decision 1a) | Set the state |
| The user | The user's own word | Close a loop (ADR-0122 decision 3c, check 1) |
| A custom MCP server, a generated source with no registry slug, or a local file | The user added it | Give evidence only. The model judges it inside the untrusted-text envelope ([untrusted-text.md](../theory/untrusted-text.md)), and code checks the cites. |

- **The key comes from an identifier field.** A fact cites the JSON path in its receipt that holds its key. Code checks that the value at that path is the key. A built-in reducer declares the identifier paths of each receipt kind in code. A generated handler declares them in its descriptor (decision 5), and the activation card shows them (decision 7). Free text is not an identifier field (decision 3). Thus a GitHub issue body that links a Linear issue gives a pointer to the Linear issue, not a fact about it (ADR-0122 decision 2).
- **A relay is not the owner.** A signature proves who delivered a receipt. It does not prove who wrote each field. Today Vercel deploys arrive as a GitHub `repository_dispatch` (#1167), and any token that can write to the repository can send one. Such an event writes no fact, and the Vercel read (#1193) sets the Vercel state (built 2026-12-26, slice 2).
- **A generated source with a registry slug** writes facts with that slug (decision 2), so it is in the class of a built-in connection.
- **Only a mail has a domain test**, because a mail has no credential. A connection has no domain test. Thus the choice between `vercel.com` and `vercel.app` has no role in authority. The domain is only a part of the key (ADR-0122 decision 3c).
- **The old guard needs no list.** A custom server never sets a state, so it never overrides a built-in source. The rule covers each kind, because it reads the class of the writer, not a list of kinds.
- **A revoked connection.** The stored keys and facts stay. A new read fails, so the verdict is `unverified` (ADR-0048 decision D). An absence never closes a loop. The history tells what Alfred knew, and only a live read gives a current state.

This rule replaces the old guard "a custom mapping cannot override a built-in verdict" (ADR-0118 decision 5, ADR-0122 Preserved behavior).

### 10. A gap and a failure are visible, on the surfaces that exist

This decision reuses existing surfaces (principle 3). ADR-0118 decision 4 shows a gap where an answer depends on it, not on a new page.

- **Why does Alfred think this?** Chat answers from the proofs of `list_loops` (ADR-0122 slice 4). Each proof cites facts, and each fact has the provenance of decision 1.
- **A handler failure is never silent.** Alfred records it with the receipt and the handler version. It goes to "Needs attention" (ADR-0100) and its alert path.
- **A receipt with no handler** goes to "Unmapped events" (ADR-0097).
- **Coverage.** The existing connection status shows the coverage facts of each source: the mode (push, poll, or read when needed), the last sync, the failure count, and the active handler version. No new settings panel exists.
- **The briefing.** The briefing names a gap only when the gap hides something from that day.

### 11. Defaults

- The interval of a poll program is the `Interval and bound` field of its source declaration (ADR-0140 decision 6). The default is 15 minutes, until production data gives a better number. The declaration can set another value. This default is an agent decision (principle 6).
- The current `mcp` rows in `integration_objects` stay as they are. ADR-0122 slice 4 deletes them.

## Across sources

| Source class | Example | What this ADR gives |
| --- | --- | --- |
| Mail | A Linear notification mail with `dmarc=pass` from `linear.app`. | The mail fact names the source, the mailbox account, the mail receipt, the handler version, and the run. ADR-0122 decision 1a still decides when a mail is a fact. |
| Event or API, with webhooks | A GitHub webhook closes a PR, then a second webhook reopens it, and the two arrive out of order. A new Linear webhook. | Core verifies the signature from the declared scheme. The raw tier stores the delivery. The handler writes facts in event-time order (decision 8). The registration and the version go on one activation card (decision 7). |
| Event or API, with no webhooks or no signature | A vendor API with a list endpoint only. | A poll program runs at the declared interval and writes a receipt when its output changes. The same handler path turns receipts into facts. |
| Built-in MCP | The Linear MCP server. | Its facts have the source `linear` and the `mcp_invocation` id as the receipt (decisions 1 and 2). A fact sets the state of the key in an identifier field of its own output (decision 9). |
| Relayed event | A Vercel deploy that arrives as a GitHub `repository_dispatch`. | The key is in `client_payload`, which GitHub does not own, so the event is a pointer and writes no fact. The Vercel read sets the state (decision 9). |
| Custom MCP | A self-hosted tracker that the owner adds. | Its first domain is the domain of its endpoint. Reads of its identifier fields extend it. The domains only route a read. A poll program captures its changes after the owner approves its card. Its facts are evidence only, and the model judges them with cites (decision 9). |
| Chat | The user says "that PR is merged". | The user's own word can close a loop (decision 9, ADR-0122 decision 3c). |
| Local file | A file that the user uploads. | Its words are evidence only (decision 9). |
| Two custom MCP servers on one domain | Two community servers for one vendor. | Stored facts decide first. Else a web search for the official server, with the citations as the receipt (decision 3). The model judges with both sources as evidence. |

## Prior art

A coding agent studied the `self-syncing-agent` reference repository on 2026-12-10. It is push only. Its model writes `verifySignature`, `handleWebhook`, `registerWebhook`, a SQL schema, and an allowed-host list. A probe loop stores raw payloads first. The model then writes the schema from what it saw. Alfred keeps the probe loop: the raw tier holds the receipts before a handler exists (decision 5).

The reference has these traps. This design avoids each one:

| Trap in the reference | What this design does |
| --- | --- |
| The owner approves raw JSON with no hash | The card approves one revision with a content hash, and the replay gate result is a fact from code (decision 7) |
| New code overwrites old code, with no history | Each version is immutable and recorded, and a rollback is possible (decisions 5 and 7) |
| A data row has no provenance | Each fact names its source, account, receipt, handler version, and run (decision 1) |
| The webhook secret is inside generated code | Core verifies from a declared scheme, and the secret stays outside the handler and the model (decision 6) |
| A handler 4xx becomes a silent 200 | Alfred records the failure with the receipt and the version, and "Needs attention" shows it (decision 10) |
| The last write wins | The vendor's event time orders the facts (decision 8) |
| No poll path | A poll program writes receipts on the same path as a webhook (decisions 4 and 5) |

## Rejected alternatives

- **A hand-written handler for each source.** Each new source then waits for a person to write code. Most sources stay `tools_only`, and the gap stays.
- **A model call for each receipt.** The cost grows with each delivery, and two runs can give different facts for one receipt. Decision 4 keeps the model out of a run.
- **No approval, the replay gate only.** The session chose this on 2026-12-10. A live handler is an effect past the turn, and ADR-0136 asks for the owner's authority for it. The owner chose the activation card on 2026-12-11.
- **Shadow mode before a version goes live.** The card shows the changed facts, and the gate runs each stored receipt. Shadow mode adds a second run path for little gain (principle 7).
- **Generated code that verifies its own signature.** The secret then enters generated code, and a wrong check accepts a forged delivery.
- **Arrival order.** A late close then overwrites an earlier reopen.
- **A learned domain makes a custom server the owner in code.** The ADR-0122 amendment of 2026-12-04 adds no new code machinery for loop closing, and it applies check 1 only to the built-in integrations. The model judges a custom source with cites (decision 9).
- **A domain test for each connection** (the first text of decision 9, until 2026-12-11). It needs a list of scopes in code, and principle 8 forbids it. The choice between `vercel.com` and `vercel.app` shows that a declared list does not match how a vendor names its things.

## Not settled

The owner settled the card for a repair on 2026-12-11 (decision 7). The amendment of decision 9 leaves two parts open. Item 3 came on 2026-12-12:

1. **The seed domains of mail.** ADR-0122 decision 1a puts `mail.domains` on each integration entry. That is a list of scopes for each integration. Keep it as a stated exception for mail, or remove it so that Alfred learns each mail domain only from a confirmed claim. With no seed, a Vercel mail stays a pointer until a read confirms its domain.
2. **The `SourceIdentity` of a generated source that is not an MCP server and has no registry slug**, for example a webhook from a self-hosted tracker. `SourceIdentity` has only `integration` and `custom_mcp`. Its class is a custom source (decision 9). Its name in stored rows is open.
3. **The account of a fact from the user's own word.** `SourceAccount` has only a credential and an MCP connection. The owner chose a direction on 2026-12-12. The user's word closes a loop as a cite (ADR-0122 decision 3c). It does not set the state of a thing. Thus a state row keeps a credential account or an MCP connection account. A user fact has no account, and the chat message is its receipt. Slice 2 decides the shape of the account field on a user fact.

## Residual risk

- **The replay gate sees only stored receipts.** A receipt kind that never arrived is not tested. "Needs attention" shows a failure when one comes.
- **Event time can be absent or wrong.** A vendor can send no event time, or two events with one time. Decision 8 then uses `observedAt` and the receipt sequence, so the order of two such facts can be wrong.
- **A learned domain can be wrong.** Alfred then reads the wrong server for a key. No code check acts on a learned domain, and each learned domain is an observation with its receipt, so the proof shows its basis.
- **An identifier path can be wrong** (decision 9). A generated handler can declare a field that the source does not own, for example a free-form payload field. The activation card shows the paths, and the owner approves them. A built-in reducer declares its paths in reviewed code.
- **A built-in identifier field can name a thing of another source.** Code cannot see this without a domain test. The model judges the verdict with cites, and the proof shows the source of each fact.
- **A custom server can return false words in a valid shape**, or words that try to steer the model. The cite is the stored output of that server, and the model reads it inside the untrusted-text envelope. The user added the server, and the history shows the source of each fact.
- **A relayed event waits for the next gather.** A failure that starts and ends between two gathers is not seen, and the row of a new deployment exists only after its check. A row that the relay set before 2026-12-26 keeps that state until a check replaces it.
- **The owner approves what the card shows.** A fact kind that no stored receipt has is not on the card.
- **A repair with no card can change new facts.** The gate proves that the stored facts do not change. A repair can still give a wrong fact for a receipt kind that is not stored yet. The facts name their handler version (decision 1), so a rollback replaces them.
- **Rule 3 of outbound-data.md is guidance.** A model can still put a private fact in the search query for an official server.

## Implementation slices

Each slice can ship alone. Slice 1 is partly built. The expand step of slice 2 is built. No other slice is built.

1. **Keys and provenance columns (issue #1996).** This is ADR-0122 slice 1: `ThingRef`, `thingKey`, and the `SourceIdentity` columns with `mcp_server_id`. It also keys each `integration_objects` row by its thing and adds the account column. Partly built (noted 2026-12-17). #2022 adds `source` and `mcp_server_id` to `integration_objects` (expand). #2025 adds `account_id` and `mcp_connection_id`, and a CHECK that requires `source` on each row except an `mcp` row (contract). #2026 adds `ThingRef` and `thingKey`, the `domain` and `key` columns with a unique index on `(user_id, domain, key)`, the parser `parseStoredSourceIdentity`, and the removal of `ObjectStateProvider` (expand). A reader finds the vocabulary of a row from the domain of its key, and the source from `source`. `ObjectVocabulary` and `thingDomains` are temporary (owner, 2026-12-12). They name the kinds of a row only until ADR-0122 slice 6 removes the kinds, and slice 6 deletes them. They are not a list of scopes (decision 9).

   **Contract (migration 0203, 2026-12-17).** The production logs since #2026 showed no key mismatches. All 2,373 rows had keys. Migration 0203 fills missing keys from the evidence used by 0201. It stops if a key is missing or conflicts with another row. The first verified fact sets the thing key. A later verified fact can confirm the same object with a different URL or scope (ADR-0122 decision 3c). The registry declares which external IDs prove this. GitHub pull requests and check suites keep their IDs across repository renames. A Vercel deployment keeps its ID with or without a preview URL (ADR-0109 rule 2). These rows keep their first thing key. The same recency and final-state checks apply to each spelling.

   A partial unique index on `(user_id, provider, kind, external_id)` covers these verified IDs and MCP health (decision 11). Other rows use `(user_id, domain, key)` for the lock and the insert. The thing key stays unique across all kinds. A conflicting insert fails the fold.

   Two Vercel projects can share a repository, branch and environment. Their thing keys differ. A stored reference by provider, kind and external id must match exactly one row to return state or change its pull count. A live pull uses the project key for the read, the count, the fold and the verdict. A Vercel activity item includes the project ID even when the read fails.

   **Release order for #1996.** Each push to `main` starts a production deployment. Use two releases. Keep the compatibility revision available for rollback.

   1. Before the first release, pause intake and scheduled work. Drain pending folds and stop all previous server and worker instances. Check that no job can start on the previous build. Save a database backup. Check the drift log and compare any suspect target with its project receipts. Stop on a mismatch. The previous build can write a second project's event into the first row even with the old unique index.
   2. Deploy the compatibility revision `37cf1d075` through migration 0203 only. It keeps `integration_objects_identity_idx`. Verify that the new build serves every instance and that no previous instance remains. Keep object work paused. A second project with the same reference would now fail the old index.
   3. Deploy the release with migration 0204. It removes only the old index. Before migration, `pnpm db:predeploy` stops if the old index exists without the 0203 index. This check cannot verify which processes still run. Verify the drain separately. Both builds in this rollout use the same project keys. Verify the index change and the project IDs on stored targets before resuming work. Replay held receipts through the normal fold.
   4. If the second release fails, redeploy the compatibility revision with the database as it stands. Never recreate the old index or run the previous fallback against split rows. If the first release fails, keep work paused and repair the compatibility deployment before resuming.

   These parts remain:
   - The guard of decision 9 still uses a list (`isSourceObjectVocabulary` in `reconcile.ts`, `loop-set.ts`, and `mcp.ts`). Decision 9 says that the old guard needs no list. This change is still to do.
   - The drop of `provider` after no stored reference names a row by `(provider, kind, external_id)`. The column for the fact that set the state is in slice 2 (migration 0206).
2. **Fact provenance and event-time order.** The fact rows of ADR-0122 slice 2 carry the five fields of decision 1. The state row gets the column for the fact that set its state. The projection orders facts by event time (decision 8). Each fact cites the identifier path of its key, and code checks it (decision 9). A relayed event writes a pointer, and the Vercel read sets the Vercel state.

   **Expand (migration 0206, 2026-12-22).** Each fold writes one `fact` row in `observations`, in the transaction of the state row. This covers the webhook, the verified pull, the loop read, and the MCP health read. No reader uses the facts yet. These points are agent decisions about the mechanism (principle 6):

   - **The row.** `observations.source` is `object_state`, the reducer. The payload holds the `SourceIdentity`, as an `activity` row does. Thus a new source adds no entry to a list. A family is one row of `integration_objects`, with the identity that slice 1 uses for its lock. The subject of the row is the digest of that identity, because an external id has no length limit and two projects can share one. `payload.object` keeps the id.
   - **The five fields.** `source`, `account`, `evidence` (the receipt), `handler` (the reducer name and its version constant), and `run`. A webhook names its `event_receipts` row and its document. An MCP health read names its `mcp_invocation` row. `evidence` is `null` for a REST read and for an MCP read that goes around the broker, because slice 3 is not built. The payload schema refuses the evidence of another route. `run` names the `loop_verification_runs` row of a loop read. Another fold gets an id of its own, which names no row.
   - **Which statements.** The store writes one fact for each statement, also when it repeats the state, and also when a guard refuses it (owner, 2026-12-24; ADR-0122 decision 2, amendment). Thus each move of `state_delivered_at` has its fact, and a confirmation from another source keeps its own source.
   - **A retry.** One receipt gives one fact. When the family already has the fact, an earlier fold decided it in the same transaction, so the retry changes nothing. It does not run the guards again: against a later row they can accept a statement that lost before.
   - **`result`.** Each fact also stores the full state of the row after its fold, or `null` when a guard refused it. One statement does not name every field, and the row keeps the others from older facts. `result` proves these fields too. It is not in the evidence hash.
   - **The times.** `observedAt` is the receipt, or the time just before the read went out. A pull request webhook gives the time of its act (`created_at`, `closed_at`, `merged_at`, or `updated_at` for a reopen and a push), so a late close does not win against a later reopen. A push or reopen payload that already holds a close gives no event time, because GitHub built it after that close.
   - **Deployment attempts (2026-12-25).** Railway and Vercel give the creation time of the deployment. Both reducers omit the event time on an attempt and keep the creation time on its target to order attempts. All targets read from one Vercel list share its request time. Vercel reducer version 2 leaves old facts intact. A version 1 attempt row can keep its creation time until the native state changes.
   - **`state_fact_id`** names the fact that set the state. Migration 0206 writes one `migrated` fact for each existing row. An unknown receipt, handler, run, source, or account stays `null`.
   - **The overlap of a deploy.** The previous server can insert a row with no fact, or change a row and leave an old `state_fact_id`. The store compares the whole row with the `result` of its fact. On a mismatch, the next fold writes a `migrated` fact for the state first. `apps/server/src/scripts/ops/replay-object-facts-committed.ts --commit` does the same for each row that no fold touches.
   - **The replay check.** The same script, with no flag, writes nothing. It makes three checks, and one never hides another:
     1. The row holds the `result` of its fact, and the identity of the first fact of its family. A difference is `needs_migrated_fact` when an older server can have made it. It is a `fault` when no guard permits it, for example a time that moves back.
     2. The arrival replay uses the order and the guards of the store. When it differs, a write is wrong or missing (`fault`).
     3. The event-time replay uses the order of decision 8. When only this one differs, the cause is that order (`event_time_order`).
   - **A migrated fact accepts the row as it is.** The check cannot prove that an older server wrote it. The report shows each field that differs, and the owner approves `--commit`.

   **The pointer of a relayed event (2026-12-26).** These points are agent decisions about the mechanism (principle 6):

   - The stored receipt of the event is the pointer. There is no second row, because the receipt has the body and the time of the delivery.
   - A `repository_dispatch` writes no fact. Only the Vercel read writes the Vercel state. Relayed facts from before this change stay, and they replay as before.
   - The gather reads the receipts of the last 7 days, at most 500, and takes the newest one for each target. It checks each target that no Vercel check covers since that delivery. Thus a new target and a failure on a green target both get a check, and a failed read leaves the pointer open.
   - The outcome that the relay claims only orders the checks: a claimed failure goes first. It is never a state.
   - A gather checks at most 25 pointed targets, apart from the 5 of the rotation (ADR-0062). One request reads all targets of a project.
   - A pointed target that is green and never failed gives no line in the briefing.

   These parts remain:
   - The projection: no reader or writer uses the event-time order yet. The store still decides with its own guards.
   - A change of category gives an `activity` row and a `fact` row today. ADR-0122 decision 2 wants one row with two readers. Until the two join, `alfred.activity.list` leaves out the fact rows, so a briefing counts the act one time.
   - The merged pull request search skips a row that is already merged, so that confirmation leaves no fact. A fold would move `state_delivered_at`, and the briefing fallback would list the merge again.
   - Apply decisions 8 and 9 to deployment reads and relays. The 2026-12-24 production replay found five `event_time_order` differences. The deployment status agreed, but replay lost the later direct confirmation. Before changing readers, verify the selected fact, source, account and times as well as the status. A migrated row with no proof of origin cannot establish a new confirmation.
   - `said`, the words of the source (ADR-0122 decision 3c). A fact holds `nativeState`, the token of the reducer.
   - The identifier path of the key and its check (decision 9).
   - The fact from the user's own word (Not settled, item 3).
3. **Receipts for poll output.** Each changed output of a poll program writes a receipt in the raw tier, with the `mcp_invocation` id. Not built.
4. **Declared signature schemes.** The closed set of schemes in core, with Standard Webhooks as the default, the scheme in the `Proof of origin` field, and a secret reference that the registration code fills. Not built.
5. **The handler runtime and the replay gate.** Precondition: the `child_process.fork` hardening of the Code Mode runtime. QuickJS runs in the process that holds each credential (ADR-0087), and this slice runs model code there with no person present. The slice holds the pure handler, the JSON-path check, immutable versions with a content hash, the descriptor of a generated source, the rollback, and the failure record with the receipt and the version. Not built.
6. **The poll runner.** It runs each poll program at its declared interval. Not built.
7. **The activation card.** The card of decision 7, with the replay-gate result and the webhook registration on one approval. Not built.
8. **Learned domains for the route of a read.** The endpoint domain, the learned domains from identifier fields, and the web search (decision 3). They have no authority (decision 9). Not built.
9. **Coverage and the "why" answer.** The coverage facts on the existing connection status, handler failures in "Needs attention", and the chat answer from `list_loops` proofs (after ADR-0122 slice 4). Not built.
