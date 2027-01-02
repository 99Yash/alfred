# The run surface: one API for our code and for the model

Status: settled by the owner, 2026-12-07. Section 2 holds the owner decisions. Section 11 has no open item.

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
10. **The `alfred` nouns follow the layers and the capabilities, not the tables or the tools** (section 3). There is one noun for each layer of memory.md and for each kind of work. Paths split where capabilities split:
    - All reads of Alfred's own outputs are one noun, `outputs`, with a `kind` filter. Each result has the author Alfred, so it is never the only citation (memory.md §3.3 rule 4).
    - A write that only some runs may use has its own path: `artifacts`, `remarks.write`, and `notes.write`.
    - The controls of this run are one noun, `run`: its memory, scratch, time, questions, sub-agents, and stored results.
    - The name lookup is `things.match`, not `resolve`. Code finds the candidates, and the model decides which one fits (memory.md §6.2).
    - The web is an integration, `integrations.web`. The people store is a `list` on `things`. The day shape goes into the day block (harness.md §3.1).
11. **Each noun uses the same read verbs, and each result has the same parts.** `find(q)` is a ranked search that returns the pack of section 7. `get(ref)` reads one item. `list(filter)` is an exact filter, newest first. `since(cursor)` returns what is new. A noun has only the verbs that fit it. Each result has `ref`, `source`, `author`, and `happenedAt`. The author is the owner, a source, a third party, or Alfred.
12. **A proposal is a method of a write path, not a noun.** Each write path has `.propose(input, { reason, sources })`. The input keeps the type of its path, so the compiler checks it. This replaces the tool `system.propose_followup` of ADR-0132, and the decisions of that ADR stay. The user's proposals are read with `outputs.list({ kind: "proposal" })`.
13. **In a background run, each write requires `{ reason, sources }`.** The Effect layer of the run gives this type. In chat, the argument is optional, because the user's request is the reason. A write that becomes `proposed` (rule 3) has the reason for its card, and an executed write has the reason in the run record and the effect ledger (ADR-0115).
14. **The selection is a part of `gather()`, and the harness owns it** (harness.md decision 12). There is no `select` path, so a program cannot skip the selection or change its order. In a background run, each `gather()` call selects: the call before the loop and each call inside it. Code checks each quote against its source. In chat, the model of the turn selects. The selection uses the model of the run: Haiku 5.5 by default, and Sol in the nightly pass. The recall log keeps what each call found and what it selected (harness.md §4.1).
15. **`gather(focus?)` takes an optional focus.** With no argument, the harness calls it before the loop, and it returns the day block and the pack (decision 8). Inside the loop, the focus is a ref or text, and the call returns only the pack. Code builds the query from a ref with the same query builder as for a trigger event: the text of the item and the things that it names. Each call counts against the budget of the run. `gather` searches all sources under one budget. `find` searches one noun.

Owner decisions for the build of harness.md §11 step 3, 2026-12-08:

16. **The tool name is the path.** The registry, dispatch, the provider, and Code Mode use one name, for example `alfred.todos.list`. A stored row that a later run reads to act holds only paths: the action policies, the workflow revisions, an approval that waits, and the checkpoint of an open run. A stored row of history keeps its old name: a tool call, a script ledger, and a chat message. The contract migration (0194) checks the rows that a run reads to act, and it does not rewrite them. If a row holds an old name, the predeploy stops, and the old server keeps serving. Then the rewrite comes in its own migration (owner decision, 2026-12-08). A server reader of such a row refuses an old name: it does not skip it. Input at a boundary is not a stored row, so it maps an old name and writes the path: a queued push from an old tab, and a call of the model, which the checkpoint saves under the path. The transcript keeps the name that the model sent. The check runs one time, because the predeploy skips an applied migration. So after 0194, the oldest supported rollback target is `5550e2349`. That server writes only paths to the policies, the revisions, and the approvals. It can save an old name from the model in a checkpoint, so dispatch still maps that name. One table in `@alfred/contracts` maps each old name to its path, for a reader of history. A retry key and an effect-ledger key use the first old name of a renamed tool, not its path (`hashToolInput` and `hashToolRequest`). Thus the server before the rename and the server after it make the same key. A retry after a deploy or a rollback finds the row that the other server wrote, and no stored key changes (owner decision, 2026-12-08).
17. **A name that a later step removes keeps its old name until that step.** These are `system.search_tools`, `system.load_tool`, `system.code_run`, and `mcp.call`, `mcp.list_tools`, `mcp.inspect_tool`, and `mcp.read` (step 9), and `system.read_user_context` (step 5; decision 27 changes this: it goes one part at a time). No tool gets a name that lives for a few weeks only.
18. **A path is camelCase**, for example `integrations.vercel.listDeployments` and `integrations.sheets.appendValues`.
19. **In a briefing run, the gather results are in the input, and the paths read live.** The tools `list_calendar_events`, `list_weather`, and `list_official_warnings` go away. The briefing request states what the gather read, as it states the day shape now. `integrations.calendar` and `integrations.weather` read the source again, so the model can try another read after a read fails (harness.md decision 29).
20. **Step 3 is three PRs, in this order:** the paths and the two roots in chat; then a refusal as a value with its fix (section 4 rule 4); then the briefing on the surface, with Code Mode reads, `web_search`, `fetch_url`, and the repair shape of ADR-0138.
21. **The Effect layers come with the briefing, in the third PR.** Chat has no run definition in code, so a layer gives chat no check at compile time. The briefing is the first run definition in code, so its layers are the first real reader of the check.

Owner decisions for PR 1b of step 3 (the merges), 2026-12-11:

22. **`record.find` reads all five context sources for now:** documents, memory, chat, object state, and Drive. Behavior does not change in step 3. Step 5 moves the memory reads to `notes` and the object-state reads to `things`. The `source` filter takes one source id (`documents`, `memory`, `chat`, `object-state`, or `drive`). A provider filter, such as `gmail`, is not built.
23. **The keyword search of one thread is a filter:** `record.find({ query, source: "chat", thread })`. With no `thread` filter, the chat source searches the past chats of all threads. The scope of chat history is the user (`userId`), not the thread of the run. There is one user, so no list of allowed threads or tables is necessary (owner decision, 2026-12-11). `thread` is `"current"` or the id of a thread of the user. `"current"` is the thread of the live chat, so a run with no chat gets a clear error. A thread id works in any run, also in a background run and in a sub-agent. A thread that does not exist and a thread of another user give the same "not found" error. Thus the error does not tell if a thread of another user exists. A deleted thread stays readable with its mark, as recall reads it ([journal.md section 3](./journal.md#3-the-parts)).
24. **`record.get(ref)` reads a message, an attachment, or a tool call** by its id, from any thread of the user (owner decision, 2026-12-11). It does not need a live chat, so it works in any run. Each read joins the thread and checks its user, so an id of another user gives `found: false`, as an unknown id does. One verb for now. A later step can move a tool call to `outputs.get`, because a tool call is a part of a run.
    - A stored document uses the same verb with `kind: "document"`. The id comes from the document list or the document handle in a search result. A read checks the document's user and returns bounded text. One path covers stored mail and other ingested records.
25. **`artifacts.append` takes `section` or `page`, exactly one:** `{ artifactId, section }` for a document, or `{ artifactId, page: { title, html } }` for pages. The handler checks the field against the medium of the artifact.
26. **A merge is not a rename.** A merge changes the input, so the old names of a merged tool are in `MERGED_TOOL_NAMES`, not in `LEGACY_TOOL_NAMES`, and `currentToolName` does not map them. Input at a boundary (a call that a checkpoint saved, or a call of the model) maps the name and the input with `mergedToolCall`. A reader of history keeps the old name, with its old label, icon, and result parser. A reader that needs only the name (a loaded tool, a card's reason) maps an old name to its first path. A merged write makes its retry key from the old name and the old input, so the old server and the new server make the same key. Migration 0197 checks that no row that a run reads to act holds an old name, as 0194 does. `system.corpus_search` returned raw corpus hits; `record.find({ source: "documents" })` returns evidence cards, which lose the `occurrences` list and the receipt `kind` (owner decision, 2026-12-11).

Owner decision, 2026-12-29, for the readers (harness.md §11 step 5):

27. **`system.read_user_context` goes away one part at a time.** Decision 17 removed it in step 5. But it also gives the unconfirmed claims, the people, the connected accounts, and the location, and the first Notes hold only what the user said or confirmed. So each part goes when its replacement ships: the people with `alfred.things`, and the claims with the writers of Notes (step 8). Chat loses no data.

## 3. The shape

The tree has two roots. `alfred` holds what Alfred owns. `integrations` holds the services outside Alfred. A built-in tool and an MCP tool have the same shape.

```ts
alfred.gather(focus?)                             // no focus: the day block (with the day shape) and the pack; a ref or text: the pack

// What came in, and what code made from it
alfred.record.find / get / list / since           // { source }: mail, past chats, webhook documents, web pages
alfred.activity.list / since                      // the activity record

// The context graph
alfred.things.match / kinds / list / get          // the people store: list({ kind: "person", by: "closeness" })
alfred.links.of                                   // read only: a link is a projection

// Memory
alfred.notes.find / get / list                    // a matter: list({ kind: "matter" })
alfred.notes.write                                // memory workflows only
alfred.instructions.find / list
alfred.instructions.save / edit / retire          // chat only

// Work, workflows, and Alfred's own output
alfred.todos.list / suggest / dismiss
alfred.workflows.list / get
alfred.workflows.draft / recheck / activate       // chat only
alfred.outputs.find / get / list                  // { kind }: briefing, remark, label, run, proposal, artifact
alfred.artifacts.create / append / update
alfred.remarks.write                              // memory workflows only

// This run
alfred.run.memory / scratch / now / ask / agents / result   // ask: chat only

// The services outside Alfred
integrations.web.search / fetch
integrations.<service>.<typedPath>                // for example integrations.linear.listIssues
integrations.gmail.account("owner@example.com").search({ q: "invoice" })
```

Each write path also has `.propose` (decision 12). In a background run, each write takes `{ reason, sources }` (decision 13):

```ts
await alfred.todos.dismiss.propose(
  ["todo_12", "todo_14"],
  { reason: "Both PRs merged yesterday.", sources: [pr1, pr2] },
); // → { outcome: "proposed", ref }

const doc = await alfred.artifacts.create({ medium: "document", title });
await alfred.artifacts.append(doc, { section: "## Costs\n..." }); // a document takes only a section
```

Which run gets which path follows [harness.md §3.1](./harness.md#31-context-read-only-on-by-default).

**From the tools of today to the paths:**

| Tool today | Path | Why the name changes |
| --- | --- | --- |
| `system.search_context`, `system.corpus_search`, `system.read_chat_history` | `record.find`, and `record.get` for a fetch by id | Decisions 9, 23, and 24 |
| `system.read_user_context` | None. The front of the user Note is in the cached prompt, and `notes.get` reads the rest | memory.md §13 step 4. It goes one part at a time (decision 27) |
| `system.list_instructions`, `edit_instruction` | `instructions.list`, `instructions.edit` | |
| `system.remember` | `instructions.save` | It stores only an Instruction. A fact that the user states goes into a Note |
| `system.forget_instruction` | `instructions.retire` | It retires the row. For a statement in a Note, memory.md §4.2 gives the meaning of "forget", and §12 lists the open parts |
| `system.list_todos`, `suggest_todo` | `todos.list`, `todos.suggest` | |
| `system.resolve_todo` | `todos.dismiss` | It only dismisses |
| `system.create_artifact`, `update_artifact` | `artifacts.create`, `artifacts.update` | |
| `system.append_artifact_section`, `append_artifact_page` | `artifacts.append` | The handle carries its medium, so one verb is type-safe (decision 25) |
| `system.author_workflow` | `workflows.draft` | It saves a draft. Its input is the `workflow({...})` object of our code |
| `system.recover_workflow` | `workflows.recheck` | It only checks a draft again |
| `system.activate_workflow` | `workflows.activate` | |
| `system.read_scratch`, `write_scratch`, `promote` | `run.scratch.read`, `write`, `promote` | |
| `system.current_time` | `run.now` | |
| `system.ask_user` | `run.ask` | |
| `system.spawn_sub_agent`, `await_sub_agent` | `run.agents.spawn`, `run.agents.wait` | |
| `system.load_result` | `run.result` | |
| `system.web_search`, `fetch_url` | `integrations.web.search`, `integrations.web.fetch` | The web is outside Alfred |
| `system.search_tools`, `load_tool`, `code_run` | None. The Code Mode index and the catalog search (decision 3) do this work | |
| `system.propose_followup` (ADR-0132, not built) | `.propose` on each write path | Decision 12 |
| Briefing: `list_emails_since`, `read_email` | `record.list({ source: "gmail", since })`, `record.get` | |
| Briefing: `list_prior_briefings` | `outputs.list({ kind: "briefing" })` | |
| Briefing: `list_loops` | `things.list({ open: true })` | Section 6 |
| Briefing: `list_activity` | `activity.list({ since, until })` | |
| Briefing: `get_day_shape` | None. The day shape is in the day block | |
| Briefing: `list_calendar_events`, `list_weather`, `list_official_warnings` | `integrations.calendar`, `integrations.weather` | |
| Briefing: `dump_briefing` | None. The run returns its result, and `deliver: to.briefing` sends it | |
| Briefing: `list_action_items`, `list_meeting_preps` | Deleted. Both return `[]` today | |

**A run definition uses the same objects:**

```ts
export const morningBriefing = workflow({
  trigger: schedule.daily({ at: "deliveryHour" }),
  brief: briefingBrief,               // prose, or a code spine such as triage
  can: [alfred.reads, integrations.reads, integrations.web],
  deliver: to.briefing,               // fixed at save (core-agent.md §3)
  budget: { usd: 0.25, steps: 8 },
});
```

**A chat turn is not a workflow** (workflows.md §7). It has no trigger and no definition that the user sees. A chat turn and a workflow share the run part: `can`, `deliver`, and `budget`. Only a workflow adds a trigger and a brief.

## 4. The rules

1. **A capability is a path in the tree.** When a run does not get a capability, its path does not exist in that run. Our code does not compile with it (Effect layers, harness.md §6). The model does not see it in the index, and dispatch refuses it.
2. **Every call goes through dispatch.** A read or a write in Code Mode is one tool-call row, with the same approval rules and the same budget as a direct call.
3. **A write returns its outcome as a value:** `executed`, `proposed`, or `refused`. A background run with no authority for a write gets `proposed`, and the proposal goes to the run's view (ADR-0132). The proposal carries the `reason` and `sources` of the call (decision 13). A run that wants the user's yes first calls `.propose` (decision 12).
4. **A refusal is a value, not an exception.** It carries its catalog code and its fix (harness.md §3.4, ADR-0138), for example `{ refused: "reauth_required", fix: "reconnect" }`. The program can act on it. A direct call that the floor refuses carries the same code and fix in its result, so the two paths give one contract. If the script drops the refusal, the `code_run` result still names each read that did not run, with its path and fix (harness.md decision 29). The repair names the account by its address (section 5), not the integration (ADR-0138, amendment 2026-12-07).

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

**As built (2027-01-02, agent decisions under principle 6):**

- **A repository has no row.** Code makes the thing from the `repo` of the rows in it, and its key is its GitHub URL (resolution.md section 12, option C). Alfred stores no state for a repository, so its `state` is null. `get` counts the things in it.
- **The `source` of a ref is the source that owns the thing.** It comes from the domain of the thing key, so the ref does not change. `factSource` is the source of the newest fact, and a later fact can change it. For example, a Vercel row that GitHub relayed has the ref `vercel:…` and the `factSource` `github`.
- **A ref is exact.** A colon and a percent sign in a `kind` are escaped. Only the parts that the source reads in any case fold to lower case, such as `owner/repo`. A branch and a project id keep their case.
- **`match` finds any reference** (owner, 2027-01-02). A URL, a key, an id, a sha, a short sha, a branch, and a number with `#` or with the words of its kind ("PR 12") each give their thing. So do the names. A `key` match comes before each name.
- **These rules keep the result small:**
  - The strongest match uses a word, and then no weaker match can use it. Thus `99Yash/alfred` does not bring `99Yash/blog`, and `acme/web` does not bring each other `web`.
  - A reference is exact, or it is not there. Only a name can be near, and a title must be nearer than a short name.
  - A plain word is not a reference. "Is main green?" does not give the branch `main` of each repository, and "3 open todos" does not give pull request 3.
  - A repository stands for the things in it. Its name does not give each pull request, CI run, or deployment.
  - A number follows the repository that the query names.
  - A kind with the strongest match gives at most 5 candidates. Each other kind gives 1. `cut` counts the others, so the result never hides a kind.
- **The measure:** 150 real chat messages gave 38 candidates before these rules and 8 after them. The 8 are correct. The 7 messages that lost their candidate had only noise, such as a pull request with the title "fix" for the word "fixed".
- **A deployment target has the name that its provider uses:** the Vercel project, or the Railway project and service. An attempt has no name, because it is history. A target gets its name at its next read. A CI run has no name, so a key or its repository finds it.
- **A shared key gives candidates.** `get` gives at most 10, and `total` counts all of them. Two pull requests with the same head commit are both candidates, because each row keeps its own head.
- **A commit is a lead, not a proof.** The store keeps the head commits of a pull request only, and one pull request for an old head. Thus a `get` or a `match` by a sha gives `gaps`, which sends the model to GitHub. The run checks it there, so no table keeps the history of each commit (owner, 2027-01-02).
- **`list` gives pages.** `next` is the cursor. A thing that gets a new fact between two pages moves to the start, so the next page does not have it.
- **A kind comes from the row, not from the registry.** Thus the removal of the declared kinds (ADR-0122 slice 6) does not change a ref. `kind` is open text, so `StateOf<kind>` is one shape for every kind.
- **`list` has no `open` filter yet.** A loop is not the same as an active state. The filter comes when `list_loops` moves to this path. Until then, the input refuses it, so a request for open work cannot give closed things.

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
| Two roots, `alfred` and `integrations` | Settled (decisions 1, 2, and 16 to 18) | Partly | The tool name is the path in the registry, dispatch, the provider, and Code Mode. Code Mode builds the nested paths with a prelude over one flat namespace of host functions (`tool-runtime/code-mode/run-read-program.ts`). The names of decision 17 keep their old form until their step. A row that a run reads to act holds only paths, and its parse is strict. Migration 0194 checks this at deploy. A row of history keeps its old name, and `LEGACY_TOOL_NAMES` maps it |
| MCP tools as typed paths, with search | Settled (decisions 2 and 3) | Not built | One generic `mcp.read(ref, args)` after `mcp.list_tools` (`tool-runtime/code-mode/host-bindings.ts`) |
| Writes in Code Mode | Settled (decision 4; ADR-0116) | Not built | Code Mode reads only. A write is a direct tool call |
| Accounts by address | Settled (decision 5) | Partly | MCP accounts are `mcp_connections` rows, addressed by `connectionId` |
| Refusals in Code Mode | Settled (§4 rule 4) | Built | The script gets the catalog code or host refusal in `refused`, the fix, and a message. A reconnect carries the target and need in `repair` when known. The host ledger keeps the approval cause and repair offer independently of the script result |
| One surface for all run kinds | Settled (decision 1) | Partly | The briefing uses Code Mode for ordinary reads, including web reads and confirmed reads from callable MCP connections. With Code Mode off, it uses direct reads without the MCP broker. Authored workflows still lack Code Mode. |
| Fresh reads of briefing inputs | Settled (decision 19) | Built | The run supplies its date and slot. `integrations.calendar.refresh` repeats the gather across connected Calendar accounts. `integrations.weather.forecast` and `integrations.weather.warnings` repeat the place lookup and the corresponding feed read. The script gets the available data and the gaps. Code Mode also reports missing measurements, fallback locations, failed reads and cuts even when the script omits them. Calendar stops at 40 events or 10 pages per account and keeps at most 40 events across accounts. Warning evidence identifies each bulletin, including one without a URL. These paths require a briefing. General Google queries still use MCP (ADR-0126). |
| Things: `kind`, `owner`, and the four calls | Settled (decision 6) | Partly | The four calls read the provider objects and the headers of the Notes about a thing with no owner (`knowledge/thing-reads.ts`), in chat. People from mail (ADR-0127), links, and the `open` filter are not built. A deployment and a CI run have no name, so `match` cannot find them. The key table keeps only the last pull request of an old head commit, so `get` can give one thing for an old commit that two had. The briefing does not have the calls |
| Rerank, foreground, and subtext | Settled (decision 7) | Not built | ADR-0021 names the Voyage rerank, but no code calls it. `rankEvidenceCards` is built (ADR-0101) |
| One `record` noun for what came in | Settled (decisions 9 and 22 to 24) | Partly | `record.find` and `record.get` replace the three tools (`tool-runtime/internal/tools/record.ts`). `source` takes a context source id, not a provider. A chat read is scoped to the user: `thread` takes `current` or a thread id, and `record.get` reads an item of any thread of the user, in any run (`chat/chat-history-retrieval.ts`). `record.list` and `record.since` are not built |
| The `alfred` nouns and the shared verbs | Settled (decisions 10, 11, and 22 to 26) | Partly | The one-to-one renames of section 3 and the merges into `record.find`, `record.get`, and `artifacts.append` are built. `MERGED_TOOL_NAMES` maps the old names at a boundary. Chat and briefings share `alfred.outputs.list` for recent briefings and the connection facts at the time of each run. `alfred.activity.list` returns source coverage and the effective delivery interval. Both bounds precede the requested bounds by the 15-minute delivery grace period (ADR-0118). `alfred.notes.find`, `get`, and `list` read the current Notes; `find` is a word search with no rerank and no pack. `find`, `list`, and `get` give pages, and an unknown cursor has its own status. A Note never lets a run fetch an address (ADR-0130 decision 3). Three tools remain local to the briefing, `list_emails_since`, `list_loops` and `dump_briefing` |
| `.propose` on each write, and the reason on a background write | Settled (decisions 12 and 13) | Not built | ADR-0132 is not built. A write has no reason today |
| Capability = path, through Effect layers | Settled (harness.md §6) | Partly | The briefing requires the Alfred, integration and web read layers in `execution/briefing-reads.ts`. The other runs have no layers yet |

## 11. Not settled

The order of work is in [harness.md §11](./harness.md#11-order-of-work). Step 3 there builds this surface.

No item of this page is open. The selection pass and the focus of `gather()` are settled (decisions 14 and 15).
