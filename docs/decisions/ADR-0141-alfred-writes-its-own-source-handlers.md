---
status: accepted
---
# ADR-0141 — Alfred writes its own source handlers, and each fact names its source, its receipt, and its handler version

**Status.** Accepted; not built. The owner settled the decisions in a design session on 2026-12-10. Issue #1996 is slice 1.

Amends:

- [ADR-0118](./ADR-0118-alfred-keeps-one-activity-record-across-every-source.md) decision 2. The source identity, the account, the receipt, and the handler version go on each fact and on each state row, not only on the activity row.
- [ADR-0118](./ADR-0118-alfred-keeps-one-activity-record-across-every-source.md) decision 3. A custom `ingest` route by push becomes a generated webhook handler. A custom `ingest` route by poll becomes a generated poll program, not the reviewed health mapping. Decision 4 here selects push or poll.
- [ADR-0118](./ADR-0118-alfred-keeps-one-activity-record-across-every-source.md) decision 5 and its Preserved behavior. The rule "a custom row cannot override a built-in provider's verdict" becomes decision 9 here.
- [ADR-0122](./ADR-0122-sources-state-facts-and-pointers-and-a-loop-carries-its-proof.md) decision 2. Each `Fact` carries its source, its account, its receipt, and its handler version. Facts are in order of the vendor's event time.
- [ADR-0122](./ADR-0122-sources-state-facts-and-pointers-and-a-loop-carries-its-proof.md) decisions 1 and 3c. A custom MCP server gets its first domain from its endpoint, and reads correct and extend its domains (decision 3). Decision 9 here gives the owner of a domain. It replaces the Preserved behavior line "A custom MCP source cannot override the verdict of a built-in source".
- [ADR-0097](./ADR-0097-inbound-ingress-registry-one-descriptor-per-source.md) item 9. The raw tier is the receipt store for generated handlers. A poll output is a receipt too (decision 5). Item 2 stays for the built-in descriptors. A generated source declares its signature scheme as data and writes no `verify` (decision 6).
- [ADR-0050](./ADR-0050-todos-persisted-open-loops-hybrid-authored-one.md) parked thread D4 ("a machine that builds machines"). This ADR un-parks D4 for ingestion only. D4 said that the owner approves the schema and the handler one time. Here, a replay gate in code replaces that approval (decision 7).

Keeps: [ADR-0140](./ADR-0140-one-change-chain-records-each-version.md) decision 6 (each source ingests activity by default, and each connection carries one source declaration). This ADR says who writes the capture code for a source with no built-in reducer.

## Why

- **Most sources have no capture.** The registry in `packages/contracts/src/integrations/registry.ts` gives each source a route. `ingest`: Gmail, GitHub, and Vercel. `live`: Drive. `tools_only`: Calendar, Docs, Sheets, Slides, Contacts, and each planned source (Linear, Slack, Notion, Railway, ClickUp, Sentry).
- **MCP has no standard "changes since T" tool.** A Code Mode program must ask each server in that server's own words.
- **A hand-written handler for each source does not scale.** The owner wants Alfred to know what happens across every integration, and a gap must be visible, never silent (owner, "record everything", 2026-11-01). The owner also named the goal "a machine that builds machines" (ADR-0050 parked thread D4).
- **Built-in ingest already handles a reopen.** `packages/assistant/src/connections/object-state/github-reducer.ts:155` maps `reopened` to `open`. `connections/activity/github-activity.ts:336` writes a row for it. A generated handler must do the same.
- **No fact or state row points back to its call.** `mcp_invocation` (`packages/db/src/schema/mcp.ts:383`) records `connection_id`, `catalog_revision_id`, `descriptor_hash`, and `args_hash`. No row of `integration_objects` or `observations` names it. No table has an `mcp_server_id` column.
- **Part of the identity is in code.** `builtInProviderForEndpoint` (`packages/assistant/src/connections/mcp/built-ins.ts:330`) maps a known MCP endpoint to its registry slug. `SourceIdentity` is in `packages/contracts/src/source-identity.ts`. `ThingRef` and `thingKey` (ADR-0122 decision 3c) are not in code.
- **The raw tier keeps each verified delivery.** `event_receipts.raw_kind` stores a kind that code does not name (ADR-0097 item 9). Thus a handler can come after the receipts that it reads.

## Words

- A **handler** is code that turns receipts from one source into facts. The agent writes it. It runs with no model call.
- A **webhook handler** is a handler for the deliveries of a source that offers webhooks.
- A **poll program** is a read-only Code Mode program. It reads one source at an interval and writes each output as a receipt.
- A **handler version** is one immutable copy of a handler or a poll program. Its content hash names it.
- A **signature scheme** is a declared rule that core code uses to verify a webhook signature.
- The **replay gate** is a check in code. It runs a new handler version over the stored receipts before the version goes live.
- A **declared domain** is a domain that a built-in source names on its registry entry. A **learned domain** is a domain that Alfred records from evidence.

## Decisions

### 1. Each fact records its source, its account, its receipt, and its handler version

Each fact holds four provenance fields:

| Field | Value |
| --- | --- |
| Source | A `SourceIdentity` (ADR-0118 decision 2) |
| Account | The credential or the MCP connection that gave the receipt |
| Receipt | The webhook delivery, the `mcp_invocation` id, or the poll receipt |
| Handler version | The version that wrote the fact |

A generated handler writes its content hash. A hand-written reducer writes its name and its declared version constant, for example `GITHUB_ACTIVITY_REDUCER_VERSION`. Built-in workflows use the same pattern (`definitionVersion`).

The state row in `integration_objects` names the fact that set its current state. Thus a reader can go from a state to its fact, from the fact to its receipt, and from the receipt to the handler version.

### 2. One vendor is one source

A known MCP server resolves to its registry slug (ADR-0118 decision 2). A Linear fact from the Linear MCP server has the source `linear`, not `mcp`. A webhook route and an MCP route of one vendor are one source. The account and the receipt tell the two routes apart.

### 3. A custom MCP server gets its domains from its endpoint, then from reads

The owner of a thing is the source that owns the domain of its `ThingRef`. Alfred finds the domains of a source in this order:

1. **The endpoint.** A custom MCP server first gets the registrable domain of its endpoint.
2. **Reads.** Reads correct and extend its domains. Each learned domain is an observation with its receipt.
3. **No claim.** When no source claims a domain, the model chooses a server at runtime (Code Mode discovery, ADR-0130).
4. **Two claims.** Two custom servers can claim one domain, and no stored fact can decide which server is official. Then Alfred may run a web search for the official server. The query names only public subjects ([outbound-data.md](../theory/outbound-data.md) rule 3). Alfred stores the result as an observation with the citations as its receipt.

A built-in declaration always wins over a web result.

Alfred does not ask the owner to confirm the domains of a custom server at connect. The owner rejected that option on 2026-12-10, because it adds work for each server, and a wrong domain can be corrected later. This amends ADR-0122 decision 3c.

### 4. Capture: a webhook handler, or else a poll program

- When a source offers webhooks, the agent writes a webhook handler.
- When a source offers no webhooks, the agent writes a read-only Code Mode poll program.
- When the vendor API cannot register a webhook, the source falls back to a poll program. The owner does not register webhooks by hand (owner, 2026-12-10).

Both run as plain code. No model takes part in a run. The Code Mode sandbox runs both (owner, 2026-12-10). A separate runtime comes only if the sandbox cannot do the job, and that needs a new decision.

### 5. Push and pull share one path

A poll program writes each output as a receipt, the same as a webhook delivery. The raw tier is the probe loop and the receipt store. A handler only turns receipts into facts.

The raw payload stays. Thus a new handler version can replay old receipts. The agent can write a handler from the receipts that it saw, not from a guess about the payload.

### 6. Core code verifies each webhook signature from a declared scheme

The agent declares the signature scheme of a source as data. Example fields: the algorithm (HMAC-SHA256), the signature header, a timestamp header and its tolerance, and a secret reference.

- Core code holds a small closed set of schemes. Core code verifies each delivery.
- The secret never enters generated code. The handler sees only verified receipts.
- A vendor with an unusual scheme needs one new scheme in core.

### 7. A new handler version needs no approval, but it must pass the replay gate

A new handler version or poll program needs no approval. The approval floor follows from the destination ([workflows.md](../theory/workflows.md) §2), and a handler writes only to Alfred's own stores. Code Mode asks only for secret reads (ADR-0130, 2026-11-19).

Before a version goes live, it must pass the replay gate over the stored receipts:

- For each receipt that the previous version handled, the new version gives the same facts.
- The new version handles the receipts that failed.

Each version is immutable. Its content hash pins it. Alfred records each version. A rollback to an earlier version is possible.

Webhook registration is an outward write. Thus it gets an approval card.

The model writes the first version and each repair. These model calls share a daily budget of $0.50 to $1 for each user (owner, 2026-12-10). Alfred has two users at most. On a day over budget, a failed handler stays failed until the next day, and the coverage panel shows the failure.

### 8. Facts are in order of the vendor's event time

The projection orders facts by the vendor's event time, not by the arrival time. A close and then a reopen give the correct state when the deliveries arrive in the opposite order.

### 9. A declared domain wins over a learned domain

- A built-in source owns the domains that it declares.
- A custom server can state facts about such a domain. Alfred stores them with their source. They are evidence for the model only. They do not set the state, and they cannot close a loop.
- When no built-in source for the domain is connected, the learned source is the owner.

This rule replaces the old guard "a custom mapping cannot override a built-in verdict" (ADR-0118 decision 5, ADR-0122 Preserved behavior).

### 10. A gap and a failure are visible

- **Why does Alfred think this?** Chat answers from the proofs of `list_loops` (ADR-0122 slice 4). Each proof cites facts, and each fact has the provenance of decision 1.
- **Coverage.** One settings panel shows the coverage of each source: its mode (push, poll, or read when needed), its last sync, its failure count, and its active handler version.
- **The briefing.** The briefing names a gap only when the gap hides something from that day.
- **A handler failure is never silent.** Alfred records it with the receipt and the handler version, and it shows in the coverage.

### 11. Defaults

- The interval of a poll program of this ADR is 15 minutes. Each source can change it. The state-watch poll of ADR-0140 keeps its own rule.
- The current `mcp` rows in `integration_objects` stay as they are. ADR-0122 slice 4 deletes them.

## Across sources

| Source class | Example | What this ADR gives |
| --- | --- | --- |
| Mail | A Linear notification mail with `dmarc=pass` from `linear.app`. | The mail fact names the source, the mailbox account, the mail receipt, and the handler version. ADR-0122 decision 1a still decides when a mail is a fact. |
| Event or API, with webhooks | A GitHub webhook closes a PR, then a second webhook reopens it, and the two arrive out of order. A new Linear webhook. | Core verifies the signature from the declared scheme. The raw tier stores the delivery. The handler writes facts in event-time order (decision 8). Registration gets an approval card. |
| Event or API, with no webhooks | A vendor API with a list endpoint only. | A poll program runs each 15 minutes and writes receipts. The same handler path turns them into facts. |
| Built-in MCP | The Linear MCP server. | Its facts have the source `linear` and the `mcp_invocation` id as the receipt (decisions 1 and 2). |
| Custom MCP | A self-hosted tracker that the owner adds. | Its first domain is the domain of its endpoint. Reads extend it. A poll program captures its changes. It owns a domain only when no built-in source for that domain is connected (decision 9). |
| Two custom MCP servers on one domain | Two community servers for one vendor. | Stored facts decide first. Else a web search for the official server, with the citations as the receipt (decision 3). |

## Prior art

The agent studied `~/Developer/oss/self-syncing-agent`. It is push only. The agent writes `verifySignature`, `handleWebhook`, `registerWebhook`, a SQL schema, and an allowed-host list. A probe loop stores raw payloads first. The agent then writes the schema from what it saw. Alfred keeps the probe loop: the raw tier holds the receipts before a handler exists (decision 5).

The reference has these traps. This design avoids each one:

| Trap in the reference | What this design does |
| --- | --- |
| The owner approves raw JSON with no hash | Each version has a content hash, and the replay gate checks it in code (decision 7) |
| New code overwrites old code, with no history | Each version is immutable and recorded, and a rollback is possible (decision 7) |
| A data row has no provenance | Each fact names its source, account, receipt, and handler version (decision 1) |
| The webhook secret is inside generated code | Core verifies from a declared scheme, and the secret stays outside the handler (decision 6) |
| A handler 4xx becomes a silent 200 | Alfred records the failure with the receipt and the version, and coverage shows it (decision 10) |
| The last write wins | The vendor's event time orders the facts (decision 8) |
| No poll path | A poll program writes receipts on the same path as a webhook (decisions 4 and 5) |

## Rejected alternatives

- **A hand-written handler for each source.** Each new source then waits for a person to write code. Most sources stay `tools_only`, and the gap stays.
- **A model call for each receipt.** The cost grows with each delivery, and two runs can give different facts for one receipt. Decision 4 keeps the model out of a run.
- **Owner approval for each handler version.** A handler writes only to Alfred's own stores, so no approval floor applies. The replay gate gives a proof that an approval of code cannot give.
- **Generated code that verifies its own signature.** The secret then enters generated code, and a wrong check accepts a forged delivery.
- **Arrival order.** A late close then overwrites an earlier reopen.
- **A custom server can never set state for a built-in domain, in all cases.** When no built-in source for the domain is connected, nothing else can own that domain. Decision 9 makes the learned source the owner in that case.

## Residual risk

- **The replay gate sees only stored receipts.** A receipt kind that never arrived is not tested. The coverage panel shows a failure when one comes.
- **Event time can be absent or wrong.** A vendor can send no event time, or two events with one time. The ADR does not give a tie rule.
- **A learned domain can be wrong.** A wrong learned domain lets a custom server own a thing when no built-in source is connected. Each learned domain is an observation with its receipt, so the proof shows its basis.
- **Rule 3 of outbound-data.md is guidance.** A model can still put a private fact in the search query for an official server.

## Implementation slices

Each slice can ship alone. None is built.

1. **Keys and provenance columns (issue #1996).** Add `ThingRef` and `thingKey` to `@alfred/contracts`. Key each `integration_objects` row by its thing. Add the provenance columns: the source, `mcp_server_id`, the account, and the fact that set the state. The fact column stays empty until fact rows exist (ADR-0122 slice 2). Not built.
2. **Fact provenance and event-time order.** The fact rows of ADR-0122 slice 2 carry the four fields of decision 1. The projection orders facts by event time (decision 8). Not built.
3. **Receipts for poll output.** Each output of a poll program writes a receipt in the raw tier, with the `mcp_invocation` id. Not built.
4. **Declared signature schemes.** The closed set of schemes in core, the scheme as data on a source, and a secret reference. Not built.
5. **The handler runtime and the replay gate.** Immutable versions with a content hash, the version record, the rollback, and the failure record with the receipt and the version. Not built.
6. **The poll runner.** It runs each poll program at its interval, with a 15-minute default. Not built.
7. **Webhook registration.** The agent proposes a registration, and the owner approves it on a card. Not built.
8. **Domain learning.** The endpoint domain, the learned domains from reads, the web search for two claims, and the ownership rule of decision 9. Not built.
9. **The coverage panel and the "why" answer.** The settings panel of decision 10, and the chat answer from `list_loops` proofs (after ADR-0122 slice 4). Not built.
