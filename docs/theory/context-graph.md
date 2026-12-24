# The context graph in plain words

This page is a short glossary. It gives one plain word for each idea in the context graph, and it shows which Alfred table holds that idea today. Use these words in ADRs and in chat. When an ADR needs a more exact term, it defines the term and points to the plain word here.

`CONTEXT.md` stays the full glossary. This page covers only the context graph.

Last verified: 2026-10-21 at `fd13e6427`.

---

## The words

**Event.** A record that something happened at one time. Alfred never changes an event after it writes it. Examples: a mail arrived, a PR merged, the user dismissed a todo. Table: `observations`.

**Thing.** Something in the world that events are about. Examples: a person, a company, a repository, a PR, an alarm, a deploy, a ClickUp task.

**Identity.** A key that names one thing, for example an email address, a PR URL, or an alarm ARN. Two records with the same identity are the same thing. Table: `entity_identities`.

**Name.** A word that the user or a source uses for a thing, for example "alfred" for the repository `99Yash/alfred`. A name is not an identity: it is not unique, and two things can have the same name. Each name link keeps its evidence. Alfred resolves a name to a thing before it acts ([memory.md](./memory.md), ADR-0123). Not built.

**Fact.** One statement from a source about one thing: this thing was in this state at this time. It names its source, account, receipt, handler version, and run (ADR-0141 decision 1). Table: `observations`, kind `fact`. Each fold of object state writes facts since migration 0205 (2026-12-22). No reader uses them yet.

**State.** The current condition of a thing, for example `open`, `merged`, or `failed`. Only a provider fact can set a state. A mail from the service itself is a provider fact for a thing that no connected provider tracks (ADR-0120). Table: `integration_objects`. Its `state_fact_id` names the fact that set the state. The store still writes this table with its own guards. It becomes a projection of the facts in a later step (ADR-0141 slice 2).

**Loop.** A thing that a pointer from any source holds open and that nothing has closed. A loop is not a separate record. A cheap model judges the verdict against the ask, and each closure cites a fact from the source that owns the thing, or the user's own word (ADR-0122 decision 3c, which supersedes the ADR-0120 definition). A matter from chat with no thing is a matter Note, not a loop ([memory.md](./memory.md), ADR-0122 decision 3d).

**Link.** A relation between two things, for example "this PR belongs to this repository" or "this person owns this task". Table: `links` (owner, 2026-12-07; not built). It is one projection with two sources: a Note statement ("Priya works at X") and a provider fact ("this PR belongs to this repository"). Each row has a valid time, so a link keeps its history. It replaces the `integration_object_relations` table of ADR-0122. The design is in [memory.md §6.2](./memory.md#62-the-name-lookup-at-the-start-of-a-turn). ADR-0127 drops the empty `entity_edges`.

**Work item.** Something that the user must do or wants to watch. It has a status, and it points to the things that it is about. Today the only work item is a todo. Table: `todos`.

**Referent.** A thing with no lifecycle that a notification is about and that no connected provider tracks, for example the Baserow alarm from SNS ([ADR-0092](../decisions/ADR-0092-notification-referent-dedup-on-the-observation-log.md)). A referent is a thing. It is not a new idea. When a provider tracks the thing, for example a PR with GitHub connected, the `integration_objects` row is the thing, and no referent is made.

**Projection.** A view that code recomputes from the stores that own its evidence. It comes in two shapes: a table that code rebuilds from events, or a read model that a query computes at read time and never persists. You can delete a projection table and build it again from the events; a read-time projection holds nothing, so there is nothing to delete. Both shapes follow the same law: recomputed as evidence arrives, never learned from their own output. The footprint verdict (ADR-0135) is the read-time kind. ADR-0127 drops the versioned projections (`entity_profiles`, `entity_edges`, `entity_co_occurrence`). `entity_nodes` and `entity_identities` stay as stable records, which a writer makes when something must point at a thing. The people store is a query over `observations`, not a table ([ADR-0127](../decisions/ADR-0127-the-people-store-is-mail-history-read-from-the-activity-record.md)). `observations` is not a projection.

## Glean's words and Alfred's words

Source: [How do you build a context graph](https://www.glean.com/blog/how-do-you-build-a-context-graph) (Glean).

| Glean's word | Plain word | Alfred today |
| --- | --- | --- |
| Trace | Event | `observations` |
| Entity, knowledge graph | Thing, identity, link | Three separate stores (see below) |
| Personal graph, semantic task | Work item | `todos` only |
| Edge with a probability | Link with a confidence | ADR-0109 does not let a probability close a loop |
| Context graph (patterns across many employees), playbook | Organization layer, template | See "The organization layer" below |

Alfred needs two of Glean's layers. The first is the personal graph: the user's own work, linked to the things that the work is about. The second is the organization around the user: the colleagues, their teams, and their roles.

## The organization layer

Alfred has one user, but that user works in an organization with other employees. Alfred sees the organization only through the user's data: mail, meetings, calendar, GitHub, and Linear. It cannot see a colleague's own mail or personal graph.

**Organization.** The company that the user works at. Node kind `organization`.

**Team.** A group of people in the organization, for example engineering. Node kind `group`.

**Person.** A colleague, a customer, or any other human. Node kind `person`. A person can have a **role**, for example "engineering lead".

The links between them already exist as edge types (`ENTITY_EDGE_TYPES`, `packages/contracts/src/user-model.ts:1017`): `works_at`, `in_org`, `member_of`, `reports_to`, and `frequent_collaborator`. Only `works_at` has a writer, the edge fold `packages/assistant/src/knowledge/gmail-edge-fold.ts`, and production has 0 edges (2026-11-15). No production code reads edges. ADR-0127 deletes the fold and the table. A role or a team is a Note statement, and its link goes into the `links` table ([memory.md §6.2](./memory.md#62-the-name-lookup-at-the-start-of-a-turn)).

**What Alfred does with a colleague's work.** Alfred knows who the colleague is, their team and role, and which things they work on. The briefing can use this as team context. Alfred tracks a colleague's work as a work item only when the user asks for it in a standing instruction. Alfred always tracks the user's own work.

**What does not apply from Glean.** Glean shows a pattern only when at least *k* employees and *n* traces show it. Alfred cannot see other employees' traces, so it cannot use that rule. A back-test on the user's past data, plus the user's approval, takes its place ([ADR-0109](../decisions/ADR-0109-a-soft-edge-closes-a-loop-only-through-a-verified-read.md)).

## Who owns which thing

Decided by the owner on 2026-10-21.

| The thing | Its one record |
| --- | --- |
| A thing with provider state or a lifecycle: a PR, a deploy, a ticket | `integration_objects` (other keys for it go in `integration_object_keys`) |
| A person, an organization, a team, a service, a repository | `entity_nodes` |
| A thing that a notification is about, and that no connected provider tracks: an SNS alarm with no ARN, a newsletter issue | `entity_nodes` with kind `referent` |
| A piece of the user's work | `todos`, which link to the things above |

A referent never copies an `integration_objects` row. When a provider row exists, the row is the thing. The old `entities` table gets no new readers or writers.

## Where Alfred is confused today

These facts are verified at the commit above.

1. **Three stores hold things.** `entities` (old memory; the nightly memory-extraction run writes it through `knowledge/team-graph.ts` and `knowledge/entity-graph.ts`, with a significance pass in `knowledge/significance.ts`; `knowledge/user-context.ts` and `knowledge/significance.ts` (used by briefings and triage) read it), `entity_nodes` (the user model), and `integration_objects` (the state of PRs, deploys, and tasks). One PR can be a referent in `entity_nodes` and also a row in `integration_objects`, and no link joins the two rows. ADR-0092 does not mention `integration_objects`.
2. **The one link table from a work object to a thing points at the old store.** The schema-only `integration_object_relations` stub referenced `entities`, not `entity_nodes`, and no code wrote it; migration 0171 dropped it. ADR-0122's projection work creates the table with its FK at `integration_objects`.
3. **No store holds the user's work except `todos`.** A meeting-notes action item, a commitment in chat, and a PR that the user is writing have no shared record.
4. **The user-model projection keeps every run, and holds only a kind.** Correction of 2026-11-15: the projection has been active since 2026-10-30. It keeps 434 runs (133,175 `entity_profiles` rows), with 0 edges, and only the triage sender kind reads it. ADR-0127 deletes it.
5. **A node has no kind.** `entity_nodes` has no kind column. The kind was in `entity_profiles`, which ADR-0127 drops. Settled (owner, 2026-12-07): the writer sets the kind, and the ref carries it ([run-surface.md §6](./run-surface.md#6-things-and-how-a-question-finds-them)).

## Is a graph database necessary?

No. Alfred's questions are one or two steps long: "what is open on this PR", "what did the user say about this alarm", "which of my todos does this notes mail change". A SQL join answers each of them. Glean also does not store raw text in a graph. It stores text that is tagged with entity IDs, because "pure graph structures are rigid". ADR-0058 makes the same decision: keep a graph model on Postgres, with no graph engine. The gap is in the data and in the links, not in the database engine.
