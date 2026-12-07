# The run surface: one API for our code and for the model

Status: partly settled by the owner, 2026-12-07. Section 2 holds the owner decisions. Section 11 holds the open items.

Read first: [harness.md](./harness.md) (what every run stands on, and Effect layers in §6), [workflows.md](./workflows.md) (one workflow class; a chat turn is not a workflow, §7), [core-agent.md](./core-agent.md) (one runner), [ADR-0124](../decisions/ADR-0124-code-mode-is-the-chat-read-path.md) (Code Mode reads), [ADR-0116](../decisions/ADR-0116-code-mode-writes-are-host-calls-under-adr-0115-attribution.md) (Code Mode writes), and [ADR-0136](../decisions/ADR-0136-an-effect-past-the-turn-needs-the-owners-authority.md) (authority for an effect past the turn).

---

## 1. The job

**Our code and the model use one set of objects.** A run definition in TypeScript and a Code Mode program that the model writes call the same paths, with the same names, under the same rules. The owner wants code that is easy to read and to compose.

**The worst errors**, in order:

1. A run reaches a capability that its definition does not give it.
2. The model and our code use different names for one thing, so the two drift (core-agent.md worst error 4).
3. A call fails at run time with an error that a type could have shown before the run.
4. The owner must maintain names that the system can find alone, for example a label for each account.

## 2. Owner decisions, 2026-12-07

1. **One surface for both readers.** Our run definitions and the model's Code Mode use the same objects.
2. **If a thing can be type-safe, it is type-safe.** An MCP tool gets a typed path, for example `integrations.linear.listIssues`. It is not a generic `mcp.read(ref, args)`.
3. **A large catalog is searched from inside Code Mode.** The index does not list every tool. The program searches the catalog of a connection, then calls the typed path that it found.
4. **Code Mode can write, under the existing authority** (this confirms ADR-0116). In a workflow, a write goes ahead when the revision approved it. The activation card asks the owner to approve these tools before the first run (harness.md decision 23). In chat, a write follows the owner's policy and the approval rules that exist.
5. **An account is named by its address, not by a label.** For example, `integrations.gmail.account("owner@example.com")`. A label is one more thing for the user to maintain.
6. **Every question about the user's life starts with the name lookup of [memory.md §6.2](./memory.md#62-the-name-lookup-at-the-start-of-a-turn).** A thing in the API answers two questions: what it is (`kind`) and who owns its state (`owner`). The model uses these facts to decide which candidate fits the question (section 6).
7. **A rerank orders the candidates for the question** (section 7). It is the Voyage rerank of ADR-0021, on top of the stable order of ADR-0101. The lower candidates are not dropped. They go into the subtext of the pack, and the model opens one on demand.
8. **`alfred.gather()` returns the day block and the cited pack** (harness.md §4), as section 3 shows. Before the loop, the run's job is its input, so the call has no argument.
9. **One `record` noun holds what came in, with a `source` filter.** Mail, past chats, and webhook documents are one noun: `alfred.record.find(q, { source: "gmail" })`. There is no noun for each kind, such as `mail` or `chats`. A new integration needs no new noun. This follows the rule that activity does not depend on its source.

## 3. The shape

The tree has two roots. `alfred` holds what Alfred owns. `integrations` holds the services outside Alfred. A built-in tool and an MCP tool have the same shape.

```ts
// What Alfred owns
await alfred.gather();                                   // the day block and the cited pack (harness.md §4)
await alfred.record.find("invoice", { source: "gmail" }); // mail, past chats, webhook documents
await alfred.instructions.find("briefing length");
await alfred.notes.find("Acme billing");                 // then alfred.notes.get(id)
await alfred.things.resolve("alfred");                   // the name lookup (memory.md §6.2)
await alfred.links.of(person, { kind: "works_at", at: "2026-03-01" });
await alfred.activity.since(cursor);
await alfred.runMemory.get("seen");

// The services outside Alfred
await integrations.vercel.listDeployments({ project: "alfred" });
const found = await integrations.linear.search("open issues assigned to me");
await integrations.linear.listIssues({ state: "open" });
await integrations.gmail.account("owner@example.com").search({ q: "invoice" });
```

`gather` and `record` are settled (decisions 8 and 9). The names of the other `alfred` nouns are a draft (section 11).

**A run definition uses the same objects:**

```ts
export const morningBriefing = workflow({
  trigger: schedule.daily({ at: "deliveryHour" }),
  brief: briefingBrief,               // prose, or a code spine such as triage
  can: [alfred.reads, integrations.reads, web],
  deliver: to.briefing,               // fixed at save (core-agent.md §3)
  budget: { usd: 0.25, steps: 8 },
});
```

**A chat turn is not a workflow** (workflows.md §7). It has no trigger and no definition that the user sees. A chat turn and a workflow share the run part: `can`, `deliver`, and `budget`. Only a workflow adds a trigger and a brief.

## 4. The rules

1. **A capability is a path in the tree.** When a run does not get a capability, its path does not exist in that run. Our code does not compile with it (Effect layers, harness.md §6). The model does not see it in the index, and dispatch refuses it.
2. **Every call goes through dispatch.** A read or a write in Code Mode is one tool-call row, with the same approval rules and the same budget as a direct call.
3. **A write returns its outcome as a value:** `executed`, `proposed`, or `refused`. A background run with no authority for a write gets `proposed`, and the proposal goes to the run's view (ADR-0132).
4. **A refusal is a value, not an exception.** It carries its catalog code and its fix (harness.md §3.4, ADR-0138), for example `{ refused: "needs_reauth", fix: "reconnect" }`. The program can act on it.

## 5. Accounts

- **One connected account:** `integrations.gmail.search(...)` uses it.
- **More than one account:** the path needs `.account(address)`. The type of `account` is the union of the connected addresses, so a wrong address or a missing account is a type error. A workflow revision can name its account, and then the short path uses that account.
- The address comes from the provider. The user sets nothing.

## 6. Things, and how a question finds them

The context graph has nine words ([context-graph.md](./context-graph.md)). The API keeps three: **thing**, **link**, and **state** (a field of a thing).

| Word of the context graph | In the API |
| --- | --- |
| Referent | A thing with `owner: "none"` |
| Loop | A query: `alfred.things.list({ open: true })` |
| Work item | A todo: `alfred.todos` |
| Identity, name | `keys` on a thing; the name lookup is `alfred.things.match` |
| Projection | Not in the API. Code makes it |

**A thing answers two questions in its type:**

- **What is it?** `kind`. An integration declares the kinds that it owns in its registry entry, for example `github` declares `pull_request` and `repository`. These kinds are typed. A thing that no source owns gets a kind from an open list with defaults: `person`, `organization`, `group`, `place`, `product`, or `other: <name>` ([memory.md §3.3](./memory.md#33-the-rules) rule 9). The writer always sets the kind. This settles item 5 of "Where Alfred is confused today" in context-graph.md.
- **Who owns its state?** `owner`. `provider` means that a source owns the state and the thing has a lifecycle, and only a provider fact sets the state. `none` means that the thing has no lifecycle, and what Alfred knows about it is in its Note.

```ts
type Thing =
  | { ref: ThingRef; kind: ProviderKind; owner: "provider"; state: StateOf<kind>; keys: Key[] }
  | { ref: ThingRef; kind: OpenKind; owner: "none"; note?: NoteRef; keys: Key[] };
```

**A ref that a person can read:** `source:kind:identity`, for example `github:pull_request:99Yash/alfred#1977`, `mail:person:priya@acme.com`, or `user:person:"my son Alfred"`. One thing can have many keys. `get` resolves any key to the one thing and returns all of its keys.

**The calls**, in the order of the name lookup:

```ts
alfred.things.match("alfred");          // step 1, code: every candidate of every kind, with its keys
alfred.things.kinds();                  // step 2: one line for each source and kind, with a count and the last sync
alfred.things.list({ kind: "deployment" }); // a set, across every source
alfred.things.get(ref);                 // one thing, with its state when a provider owns it
alfred.links.of(ref, { kind, at });     // relationships, with their history
```

**Three examples.**

- "What's the update on Alfred?" from the owner. `match` finds the repository `99Yash/alfred` from the owner's login, and Alfred itself from the runtime config. They are one thing, so the model reads its activity.
- The same question from another user. `match` finds a repository and `user:person:"Alfred"` from the Note about the user's son. Both fit "what's the update on", so Alfred asks which one. "Is Alfred green?" fits only the repository. No rule names a kind or a user.
- "What's the status of all my deployments?" No name matches. `kinds()` shows the deployment kinds of each connected source. The model lists them, and the reply states the coverage, for example "Netlify is not connected".

## 7. The pack: rerank, foreground, and subtext

1. **Recall (code).** The name match, vector search, and full-text search, joined with RRF and ordered by `rankEvidenceCards` (ADR-0101). The order is stable.
2. **Rerank.** Voyage `rerank-2.5-lite` (ADR-0021) reads the whole user message and the top candidates: kind, keys, Note title, and recent activity. It finds the candidates that fit the question, not only the name. Voyage is already the embedding provider, so no new destination gets data ([outbound-data.md](./outbound-data.md)). The run record logs the rerank scores, so a trace can explain the order.
3. **Two tiers.** The foreground holds the top candidates with full facts. The subtext holds one line for each lower candidate: what it is, why it matched, and its ref. The model opens a subtext line with `get(ref)` only when the question needs it.
4. **The model decides the fit.** The rerank decides only the order and the tier. A weak match goes into the subtext. Code never drops it without a trace (principle 4).

The name lookup, Instruction recall ([harness.md §4.1](./harness.md#41-recall-for-instructions)), and search return this one pack shape.

How a reply in chat uses a subtext item is a rule of the voice, not of retrieval: see the aside in [core-agent.md §5](./core-agent.md#5-the-voice).

## 8. Type safety

- **Built-in tools:** the types come from the tool's Zod schema at compile time. This is true for our code and for the model's index.
- **MCP tools:** a catalog arrives at run time, so code makes the types at the start of the run from the JSON Schema of each tool. The model sees them as TypeScript in the index. Dispatch parses each input against the same schema. Our compiled code cannot know the catalog of a server that the user connects later. So our code reaches an MCP tool only through a typed path that a revision pins, or through the model.
- **Search, then a typed call** (decision 3). The program searches the catalog, and the result gives the typed path and its input type.

## 9. What the model owns, and what code owns

| Question | Owner |
| --- | --- |
| Which paths to call, and in which order | Model, or the code spine of a workflow |
| Which catalog tool fits a need (the search) | Model |
| Which paths exist in a run | Code (the run's capabilities) |
| That every call goes through dispatch, with its approval rule | Code |
| That an input matches its schema | Code (types and the parse at dispatch) |
| Which account a short path uses | Code (the only account, or the revision's account) |
| Which candidate fits the question | Model |
| The order and the tier of the candidates | Code (recall, `rankEvidenceCards`, and the rerank) |

## 10. Theory state and code state

| Part | Theory | Code | The gap today |
| --- | --- | --- | --- |
| Two roots, `alfred` and `integrations` | Settled (decisions 1 and 2) | Not built | Code Mode globals are tool names split on "." (`system.*`, `vercel.list_deployments`, `contacts.*`), in `tool-runtime/code-mode/run-read-program.ts` |
| MCP tools as typed paths, with search | Settled (decisions 2 and 3) | Not built | One generic `mcp.read(ref, args)` after `mcp.list_tools` (`tool-runtime/code-mode/host-bindings.ts`) |
| Writes in Code Mode | Settled (decision 4; ADR-0116) | Not built | Code Mode reads only. A write is a direct tool call |
| Accounts by address | Settled (decision 5) | Partly | MCP accounts are `mcp_connections` rows, addressed by `connectionId` |
| One surface for all run kinds | Settled (decision 1) | Not built | The briefing has its own tool set with no registry and no dispatch (`briefings/agent/tools.ts`). An authored workflow has no Code Mode |
| Things: `kind`, `owner`, and the four calls | Settled (decision 6) | Not built | `entity_nodes` has no kind column. Object state reads exact ids only |
| Rerank, foreground, and subtext | Settled (decision 7) | Not built | ADR-0021 names the Voyage rerank, but no code calls it. `rankEvidenceCards` is built (ADR-0101) |
| One `record` noun for what came in | Settled (decision 9) | Not built | Three tools: `system.search_context`, `system.corpus_search`, and `system.read_chat_history` (`tool-runtime/`) |
| Capability = path, through Effect layers | Settled (harness.md §6) | Not built | Effect is used only in the MCP manager and `infra/` |

## 11. Not settled

The order of work is in [harness.md §11](./harness.md#11-order-of-work). Step 3 there builds this surface.

- **The names of the other `alfred` nouns** and their methods (section 3 is a draft). `gather` and `record` are settled.
- **How the selection pass of a background run looks as a call** (harness.md decision 12).
- **The input of a second `gather()` call from inside the loop.** The nightly pass calls Gather again for each candidate (harness.md §4), so that call needs a focus.
