# Memory entries: the shape, the index, the selection, and the history

Date: 2026-12-07. Scope: the shape of an Instruction and of a Note, and how a run finds them ([memory.md](../theory/memory.md) §2, §3, §5.3, §6.1, §6.2; [harness.md](../theory/harness.md) §4, §4.1, §12). Read-only research. No code was changed. The repo was at `3755a5652`.

Status: research input. The owner did not decide anything from it yet.

## 1. The question

How do AI products structure and retrieve long-term memory entries? What should Alfred take for its Instructions and Notes?

For each product, this file answers four parts:

1. **The shape of one entry.** Is there a title or name, a short description, and a full body? Who writes the title?
2. **The index.** What does the model see by default? How does it open the full entry?
3. **Selection.** How does a run select the entries that apply?
4. **Updates and history.** How does an entry change? Is there a version history? How does a relationship keep its history?

It also tests an idea from the owner: **each entry has a title and a full description, and the title is a sharper search target than the body.** Section 4 gives the evidence for and against it.

Source keys. Each claim in this file has one of these keys. Section 6 gives the URL and the date of each read.

| Key | Source |
| --- | --- |
| [A-mem] | Anthropic, "The components of agent memory", published 2026-11-06 |
| [A-tool] | Claude API docs, "Memory tool" |
| [CC-mem] | Claude Code docs, "How Claude remembers your project" |
| [CC-skill] | Claude Code docs, "Skills" |
| [CC-local] | The auto-memory directory of this repo on the owner's machine (observed, not documented) |
| [A-ctx] | Anthropic, "Introducing Contextual Retrieval", published 2024-09-19 |
| [Cur-2025] | Cursor docs, "Rules", Wayback snapshot of 2025-06-30 |
| [Cur-mem-2025] | Cursor docs, "Memories", Wayback snapshot of 2025-07-16 |
| [Grok-rules] | Grok Build docs, "Rules" (cursor.com/docs now redirects here) |
| [Cur-log] | Cursor changelog page |
| [WS-2025] | Windsurf docs, "Cascade Memories & Rules", Wayback snapshot of 2025-09-22 |
| [Devin-rules] | Devin docs, "Devin Local Customizations" (docs.windsurf.com now redirects here) |
| [OAI-help] | OpenAI Help Center, "Memory in ChatGPT" (page says "Updated: 5 days ago") |
| [OAI-blog] | OpenAI, "Memory and new controls for ChatGPT", 2024-02-13, with updates to 2025-06-03 |
| [Letta-blocks] | Letta docs, "Memory blocks" |
| [Letta-arch] | Letta docs, "Archival memory" |
| [Letta-memfs] | Letta docs, "MemFS" (Letta Code) |
| [MemGPT] | Packer et al., "MemGPT: Towards LLMs as Operating Systems", arXiv 2310.08560 v2, 2024-02-12 |
| [Mem0-paper] | Chhikara et al., "Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory", arXiv 2504.19413 v1, 2025-04-28 |
| [Mem0-how] | mem0 docs, "How Mem0 Works" |
| [Mem0-add] | mem0 docs, "Memory Operations - Add" |
| [Mem0-v3] | mem0 docs, "OSS v2 to v3 Migration" |
| [Mem0-hist] | mem0 API reference, "Memory History" |
| [Zep] | Rasmussen et al., "Zep: A Temporal Knowledge Graph Architecture for Agent Memory", arXiv 2501.13956 v1, 2025-01-20 |
| [Graphiti] | getzep/graphiti on GitHub: the README and `graphiti_core/edges.py` and `nodes.py` at `main` `736cc2a1bf` (2026-12-01) |
| [LME] | Wu et al., "LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory", arXiv 2410.10813 v2, 2025-03-04 |
| [D2Q] | Nogueira et al., "Document Expansion by Query Prediction", arXiv 1904.08375 v2, 2019-09-25 |

## 2. The products

### 2.1 Anthropic: the article, and the memory tool of the Claude API

**The article** ([A-mem], 2026-11-06) gives four layers: transcripts, memory notes, memory representations (for example a wiki), and injected context. An offline pass, "dreaming", connects the layers.

1. **Shape.** The article gives no schema for a note. It shows free-form files, folders by purpose, and wiki pages with links. It does not discuss a title or a description as a search target.
2. **Index.** It cites the `MEMORY.md` of Claude Code as the example of a small injected index: "This header serves as an index, which shows Claude what it knows and where to find it." A wiki gives a second path: "These links effectively provide Claude with a map it can use to sift through its memory." The article also warns: "Injected memories use up valuable tokens, and an incorrect note can be carried into every session."
3. **Selection.** The model selects. It reads the index or the links, and then opens files. This can fail: "Sonnet 4.6 often didn't read files from its memory directory". On CL-Bench, a prompt to read memory first nearly doubled the score of Sonnet 4.6 (0.330 to 0.641). Sonnet 5 read memory first 9 times in 10 with no prompt. On the Stainless corpus, wiki plus search scored 61%, and search alone scored 53%.
4. **History.** The article gives no version history. Dreaming corrects notes against the transcripts: "The transcript gave Claude a ground truth to validate its memory against." It gives no mechanism for valid time.

**The memory tool** ([A-tool]):

1. **Shape.** A memory is a file under `/memories`. The model chooses the path. So the file name is the only title, and the model writes it. The tool has no field for a description.
2. **Index.** By default the model sees nothing. The API adds a system prompt: "IMPORTANT: ALWAYS VIEW YOUR MEMORY DIRECTORY BEFORE DOING ANYTHING ELSE." The model calls `view` on `/memories` and gets a list of paths and sizes, "up to 2 levels deep". Then it calls `view` on one path to read the file.
3. **Selection.** The model selects from the file names. No search command exists. The tool has `view`, `create`, `str_replace`, `insert`, `delete`, and `rename`.
4. **History.** No version history. `str_replace` edits in place. The docs suggest: "Periodically delete memory files that haven't been accessed in a long time."

### 2.2 Claude Code: CLAUDE.md, rules, auto memory, and skills

**CLAUDE.md and rules** ([CC-mem]). The user writes them. The files above the working directory load at launch. A rule in `.claude/rules/` with no `paths` loads at launch. A rule with `paths` loads when Claude reads or edits a file that matches the glob. "`paths` is the only field Claude Code reads from a rule; any other field is ignored without an error." So a rule has no description, and the model never selects a rule. Code selects it by path.

**Auto memory** ([CC-mem]):

1. **Shape.** One topic file for each memory, and one `MEMORY.md` index with "one line per memory". Claude writes both. The docs name two frontmatter fields: `type` (`user`, `feedback`, `project`, `reference`) and `modified`, which Claude Code writes as an ISO 8601 time. The docs do not name `name` or `description`. **Observed, not documented** [CC-local]: in this repo's memory directory, 152 of the 153 topic files have `name` and `description` frontmatter, and Claude wrote each one. Example: `description: "Copy/marketing voice for Alfred — Apple or Nike, no em-dashes"`.
2. **Index.** "the first 200 lines or 25KB of `MEMORY.md`, whichever comes first, load at session start." Code checks the size after each write. Near the limit, it tells Claude to "keep one line per entry, move detail into topic files, and merge or drop stale entries". "Claude Code doesn't load topic files ... at startup. Claude reads them on demand using its standard file tools when it needs the information."
3. **Selection.** The model selects from the index lines and opens a file with a file read. No embedding and no search index exist.
4. **History.** No version history. Claude edits or deletes the file. The `modified` field shows "how current the fact is".

**Skills** ([CC-skill]). A skill is not memory, but it uses the pattern of the owner's idea most directly.

1. **Shape.** `name`, `description`, an optional `when_to_use`, and a body (`SKILL.md` and its files). The user or the author writes the description: "What the skill does and when to use it. Claude uses this to decide when to apply the skill."
2. **Index.** "skill descriptions are loaded into context so Claude knows what's available, but full skill content only loads when invoked." Each entry is capped at 1,536 characters. The whole listing has a budget of 1% of the context window. Over the budget, "Claude Code drops some descriptions ... which removes the keywords Claude needs to match your request."
3. **Selection.** The model reads the descriptions and decides. The troubleshooting advice for "Skill not triggering" is: "Check the description includes keywords users would naturally say". `disable-model-invocation: true` removes the description from context.
4. **History.** No history in Claude Code. The `skill-creator` plugin has "Description tuning": it "generates should-trigger and should-not-trigger prompts, measures the hit rate, and proposes description edits". This is a measurement tool. The docs publish no result from it.

### 2.3 Cursor (now Grok Build): Rules and Memories

`cursor.com/docs/context/rules` and `cursor.com/docs/context/memories` redirect (HTTP 308) to `docs.grok.com/build/agents-window/rules`. The Cursor changelog shows a banner: "Cursor is now Grok Build" [Cur-log]. So this file uses two sources: an archived Cursor page of 2025, for the four names that the question asks about, and the current Grok Build page.

1. **Shape.** A project rule is an `.mdc` file with frontmatter `description`, `globs`, and `alwaysApply`, then a body. The user writes the description. The example is `description: RPC Service boilerplate` [Cur-2025].
2. **Index and selection.** The 2025 table of rule types, verbatim [Cur-2025]:

   | Rule Type | Description |
   | --- | --- |
   | Always | Always included in the model context |
   | Auto Attached | Included when files matching a glob pattern are referenced |
   | Agent Requested | Rule is available to the AI, which decides whether to include it. Must provide a description |
   | Manual | Only included when explicitly mentioned using @ruleName |

   The FAQ: "For Agent Requested , make sure a description is defined." The current page uses new names: Always Apply, Apply Intelligently, Apply to Specific Files, and Apply Manually [Grok-rules]. On the description it says: "When Agent decides it's relevant based on description", "Agent reads the description and pulls the rule in when relevant.", and "Otherwise, the description of the rule will be presented to the Grok Build Agent to decide if it should be applied." So for an Agent Requested rule, the model sees only the description, and it pulls in the body on demand. No page says that an embedding or a keyword search takes part.
3. **Memories** [Cur-mem-2025]. "Memories are automatically generated rules based on your conversations in Chat." A sidecar model extracts them: "Background-generated memories require user approval before being saved". The agent can also make one with a tool call. The page does not give the shape of a memory or how it is selected. The current docs do not mention Memories. The memories URL redirects to the rules page [Grok-rules]. I did not find a dated notice of the removal.
4. **History.** No page mentions a version history. Project rules live in the repository, so git keeps their history [Cur-2025].

### 2.4 Windsurf (now Devin): Memories and Rules

`docs.windsurf.com/windsurf/cascade/memories` redirects (HTTP 307) to `docs.devin.ai/desktop/cascade/memories`. That page is "Devin Local Customizations", and it does not cover memories [Devin-rules]. So this file uses the archived Windsurf page of 2025-09-22 [WS-2025] and the current Devin page.

1. **Shape.** Two kinds. Memories: "Cascade can automatically generate and store memories if it encounters context that it believes is useful to remember." The user can also ask Cascade to "create a memory of …". Rules: the user writes them. "Rules files are limited to 12000 characters each." The page does not give the fields of a memory.
2. **Index and selection.** For memories: "Cascade will retrieve them when it believes that they are relevant." The page does not say how. For rules, four activation modes, verbatim [WS-2025]:
   - "Manual : This rule can be manually activated via @mention in Cascade's input box"
   - "Always On : This rule will always be applied"
   - "Model Decision : Based on a natural language description of the rule the user defines, the model decides whether to apply the rule."
   - "Glob : Based on the glob pattern that the user defines (e.g. .js, src/**/ .ts), this rule will be applied to all files that match the pattern."

   The Devin page keeps the same four as `trigger:` values: `always_on`, `glob`, `model_decision` ("When the agent decides the rule's description is relevant"), and `manual` [Devin-rules].
3. **History.** "To edit an existing memory, simply click into it and then click the Edit button." [WS-2025]. No page mentions a version history.

### 2.5 ChatGPT: saved memories and reference chat history

1. **Shape.** Two mechanisms and a third, separate feature [OAI-blog], [OAI-help].
   - **Saved memories**: details that the user asks ChatGPT to remember, or that it saves as useful context. "Legacy saved memories use a more explicit list of individual memory items." No source gives a title field.
   - **Reference chat history** (2025-04-10): "insights ChatGPT gathers from past chats". "information derived from chat history can change" over time.
   - **Improved memory**: it "continually updates a broader summary of relevant context." The user sees a "memory summary".
   - **Custom instructions** are separate: "direct guidance you write about what ChatGPT should know and how it should respond." This matches the line between an Instruction and a Note in Alfred.
2. **Index.** No source says what is in the prompt by default, or how the model reads chat history.
3. **Selection.** "ChatGPT looks for relevant context only when it's likely to improve a response." The method (embedding, summary, or model) is not public. Below a response, "Sources" can show the past chats or saved memories that shaped it, and the user can mark a source as relevant or not relevant.
4. **History.** The user corrects in chat, edits, or deletes. "Don't mention this again reduces future references to the information." On some plans, "saved-memory controls can also include search, sorting, automatic prioritization, and version history." The page does not say which plans.

### 2.6 Letta and MemGPT: memory blocks and archival memory

**MemGPT** ([MemGPT]). The prompt has three parts: "the system instructions, working context, and FIFO Queue". Working context is "a fixed-size read/write block of unstructured text, writeable only via MemGPT function calls." Outside the prompt: recall storage (the full message history) and archival storage ("a read/write database storing arbitrary length text objects"). Archival search uses embeddings, and the default setup uses "PostgreSQL for archival memory storage with vector search enabled via the pgvector extention", with an HNSW index. Results are paged. On deep memory retrieval with GPT-4, accuracy went from 32.1% to 92.5% with MemGPT.

**Letta memory blocks** ([Letta-blocks]):

1. **Shape.** A `label` ("a unique identifier for the block"), a `description` ("describes the purpose of the block"), a `value` (the contents), a `limit` in characters, and an optional `read_only`. The developer writes the label and the description when the developer makes the block.
2. **Index.** Blocks "are always visible - no retrieval needed." They "are simply prepended to the agent's prompt in an XML-like format", with the description, the size, and the value of each block.
3. **Selection.** None, because every block is in context. The description has a different job: "The `description` is the main information used by the agent to determine how to read and write to that block." So it guides the write, not the search.
4. **History.** The page gives none, and "the last write wins". **MemFS** in Letta Code changes this [Letta-memfs]. Each memory is a Markdown file with `name` and `description` frontmatter. "Files at the memory root are loaded into the agent's system prompt on every turn." Directories with their own `MEMORY.md` index stay out of context. "Every memory edit is committed to the MemFS git repository."

**Letta archival memory** ([Letta-arch]). "a general-purpose vector DB". The tools are `archival_memory_insert` and `archival_memory_search`. Search is semantic, with optional `tags` and pages. It is not in context, and it "must be queried on-demand via tools". The docs say not to use it for "Information that should always be visible."

### 2.7 mem0

1. **Shape.** A memory is a short fact in natural language, with metadata and scope ids (`user_id`, `agent_id`, `run_id`). The paper gives no title field [Mem0-paper]. An LLM extracts the facts. The user does not write them.
2. **Index.** Nothing is in the prompt by default. The application calls `search` and puts the results in the prompt [Mem0-how].
3. **Selection.** The 2025 paper: the extraction step reads the newest message pair, a rolling summary, and the last m = 10 messages. For each candidate fact, the update step retrieves the top s = 10 similar memories by embedding. An LLM then picks ADD, UPDATE, DELETE, or NOOP through a function call [Mem0-paper]. **The current version is different** [Mem0-v3]. Extraction is "Single-pass ADD-only (one LLM call, no UPDATE/DELETE)". The reason: "The model spends its capacity on understanding the input rather than diffing against existing state." Retrieval is "Multi-signal hybrid search (semantic + BM25 keyword + entity matching)". Only semantic results are candidates. BM25 is "a boost signal, not a recall expander." The page reports LoCoMo 71.4 to 91.6 and LongMemEval 67.8 to 93.4 for the new version. It gives no date.
4. **History.** "When information changes, the new fact is stored alongside the old one." The rank is expected to show the current fact [Mem0-v3]. An application corrects a memory with an explicit `update` or `delete` [Mem0-how]. The history API returns `old_memory`, `new_memory`, and `event` (ADD, UPDATE, or DELETE) for each change [Mem0-hist]. The graph variant Mem0g marks an old relation invalid, "rather than physically removing them to enable temporal reasoning" [Mem0-paper]. LoCoMo J score in the paper: full context 72.90%, Mem0g 68.44%, Mem0 66.88%, Zep 65.99%, OpenAI 52.90%.

### 2.8 Zep and Graphiti

1. **Shape.** Three subgraphs: episodes (the raw input, with no loss), semantic entities, and communities [Zep]. An entity node has a `name`, a `name_embedding`, and a `summary` [Graphiti]. An entity edge has a `name` (the relation), a `fact` (text), a `fact_embedding`, and the `episodes` that cite it [Graphiti]. An LLM writes all of them from the episodes.
2. **Index.** Nothing by default. The application searches and puts the results in the prompt.
3. **Selection.** Three search methods: "cosine semantic similarity, Okapi BM25 full-text search, and breadth-first search" [Zep]. The search runs on **the fact for an edge**, **the name for a node**, and **the name for a community**. A community name is "a set of keywords and phrases" that an LLM makes from the community summary. Rerankers: RRF, MMR, episode mentions, node distance, and a cross-encoder. For entity resolution, Zep embeds the name of the entity, and a full-text search over names and summaries adds candidates. An LLM then decides if a candidate is a duplicate.
4. **History.** Bitemporal. Each edge has two times on the axis of truth and two on the axis of the system [Zep]. In code [Graphiti]: `valid_at` ("when the fact became true"), `invalid_at` ("when the fact stopped being true; soft deadlines are not invalid_at"), and `expired_at` ("when Graphiti marked the edge as invalidated (transaction time)"). An LLM compares a new edge with related edges. When they conflict in time, the old edge gets `invalid_at`. "When information changes, old facts are invalidated — not deleted." The backends are graph databases: "Neo4j, FalkorDB, Amazon Neptune, or Relate". Postgres is not on the list.
   Results: LongMemEval with gpt-4o 71.2% (full context 60.2%), with the context down from about 115k tokens to 1.6k [Zep].

## 3. Comparison

| Product | Shape of one entry | Who writes the title | What the model sees by default | Selection | History |
| --- | --- | --- | --- | --- | --- |
| Claude memory tool | A file; the path is the only title | The model | Nothing; a system prompt tells it to `view` the directory | The model, from file names | None; edit in place |
| Claude Code CLAUDE.md and rules | A file; a rule has only `paths` | The user | All files without `paths` | Code, by glob on the file that Claude reads | git, if the user commits it |
| Claude Code auto memory | Topic file with `type`, `modified`; `name` and `description` observed | The model | The first 200 lines or 25KB of `MEMORY.md`, one line for each memory | The model reads the index, then a file | None; `modified` time only |
| Claude Code skills | `name`, `description`, `when_to_use`, body | The author | Names and descriptions, up to 1% of the window | The model, from the description | None in the product |
| Cursor / Grok Build rules | `description`, `globs`, `alwaysApply`, body | The user | Always rules in full; the description of Agent Requested rules | Always; glob (code); description (model); `@` mention (user) | git for project rules |
| Cursor Memories (2025) | Not documented | A sidecar model, with user approval | Not documented | Not documented | Not documented |
| Windsurf / Devin rules | A description and a body; 12000 characters | The user | Always On rules; the description of Model Decision rules | Same four modes as Cursor | Not documented |
| Windsurf Memories (2025) | Not documented | Cascade or the user | Not documented | "when it believes that they are relevant" | Edit in place |
| ChatGPT | Short items, or a summary; no title | The model (or the user asks) | Not public | "only when it's likely to improve a response"; method not public | "version history" on some plans |
| Letta blocks | `label`, `description`, `value`, `limit` | The developer | Every block, in full | None needed | None; MemFS adds git |
| Letta archival | A passage with tags | The model | Nothing | The model calls semantic search | Not documented |
| mem0 | A short fact and metadata | An LLM | Nothing; the app searches | Semantic candidates, with BM25 and entity boosts | ADD-only now; a history API with old and new values |
| Zep / Graphiti | Node: name, summary. Edge: relation name, fact | An LLM | Nothing; the app searches | Cosine, BM25, graph walk on fact and name; rerank | Bitemporal: `valid_at`, `invalid_at`, `expired_at`; never deleted |

## 4. The owner's idea: a title and a full description

The idea: each entry has a title and a full description. The title is a sharper search target than the body, and it helps the model decide what to search for.

### 4.1 Evidence for

- **Products that let the model choose put a short text in front of the body.** Cursor (Agent Requested), Windsurf (Model Decision), Claude Code skills, and the Claude Code `MEMORY.md` index all show the model a short line and keep the body out [Cur-2025], [WS-2025], [CC-skill], [CC-mem]. Anthropic calls the index the thing that "shows Claude what it knows and where to find it" [A-mem].
- **The short text decides the result.** The Cursor FAQ says that an Agent Requested rule with no description does not apply [Cur-2025]. The skills docs say that when the listing drops a description, it "removes the keywords Claude needs to match your request" [CC-skill].
- **A name is a separate search target in Zep.** Zep embeds the entity name apart from the summary, and it searches nodes and communities by name [Zep], [Graphiti]. A community name is a set of keywords that an LLM writes only for the search.
- **A model-written key added to the body improves recall. This is measured.**
  - LongMemEval: when the key is the body plus the user facts that an LLM extracts (K = V + fact), recall@k goes up by 9.4% on average, and the final accuracy goes up by 5.4% [LME].
  - Contextual Retrieval: a short context that Claude writes, put before each chunk before the embedding and the BM25 index, cuts the top-20 failure rate by 35% (embeddings only), 49% (with BM25), and 67% (with a reranker) [A-ctx].
  - Doc2Query: the authors add the queries that a model predicts to each document before the index step, and report "the state of the art in two retrieval tasks" [D2Q]. I read only the abstract.

### 4.2 Evidence against

- **A short key that replaces the body is worse than the body. This is measured.** LongMemEval: "using these condensed forms alone does not enhance the memory recall performance." With sessions as values, recall@5 fell from 0.706 (the body as the key) to 0.572 (a summary as the key). With rounds as values, a keyphrase key reached 0.282, and the body reached 0.582 [LME].
- **A bad extra key can also hurt.** LongMemEval: with rounds as values, K = V + keyphrase lowered recall@5 from 0.582 to 0.478 [LME]. So the kind of key matters. Facts helped. Keyphrases did not.
- **A gate that shows only titles fails when the model does not open the entry.** "Sonnet 4.6 often didn't read files from its memory directory" [A-mem]. Claude Code has a whole troubleshooting section for "Skill not triggering" [CC-skill]. A miss of this kind is silent: nothing records that the model skipped the entry.
- **The search systems search the body.** Zep searches the fact text of an edge [Zep]. mem0 searches the fact text [Mem0-v3]. Letta archival search is semantic over the passage [Letta-arch]. None of them adds a title to a fact.
- **A title that names the subject does not describe when the entry applies.** Cursor, Windsurf, and Claude Code skills ask for a description of *when* to use the entry: "What the skill does and when to use it" [CC-skill]. A title such as "Emoji rule" does not tell the model that the rule applies to a briefing.

### 4.3 Did a product measure it?

No product published a measurement of a title against a body for a memory entry. The closest results:

- **LongMemEval** [LME] measured the key design directly. Its result: add a model-written key to the body, and do not replace the body with it.
- **Contextual Retrieval** [A-ctx] measured a model-written context line that goes in front of each chunk, for both the embedding and BM25.
- **Claude Code `skill-creator`** measures the hit rate of a skill description on should-trigger and should-not-trigger prompts [CC-skill]. The docs give the method, not a result.

**Verdict.** The evidence supports the idea in one form: a short, model-written line that is **added** to the body in the index, and that says **when the entry applies**. The evidence is against a title that **replaces** the body in the index, and against a title that is the **only** thing the model sees before it decides.

## 5. What Alfred should take

### 5.1 Take

| # | Take | Why | Maps to |
| --- | --- | --- | --- |
| T1 | **One index line for each Instruction, written by the model, in the shape "what it is and when it applies".** Example: for "never use emojis", the line "No emojis. Applies to any prose that Alfred writes: chat, briefing, drafts." | Cursor, Windsurf, and Claude Code skills select on a description of *when*, not on a subject title [Cur-2025], [WS-2025], [CC-skill]. It gives the vector matcher a target for a general rule, which is the hardest miss of harness.md §4.1. | harness.md §4.1 "The index"; §12 |
| T2 | **Index the line with the body, not in place of it.** Embed and full-text index each part of the Instruction with the line added (K = V + line). Keep the body parts that §4.1 already indexes. | LongMemEval: K = V + fact helps; a short key alone hurts [LME]. Contextual Retrieval: the context goes in front of the chunk, and both go into the index [A-ctx]. | harness.md §4.1 "The index" |
| T3 | **The user sees the line and can edit it.** The memory page shows it next to the Instruction, with a mark such as "written by Alfred, used to find this rule". A user edit replaces it. | Cursor shows its generated Memories to the user for approval [Cur-mem-2025]. ChatGPT shows "Sources" and lets the user mark one as not relevant [OAI-help]. A visible line lets the user fix a recall miss. No card is needed, because the line is not the Instruction. | memory.md §5.3; §12 ("What the user sees of Notes") |
| T4 | **The recall log records which matcher found each id, and whether the index line took part.** | Claude Code `skill-creator` measures a description by its hit rate [CC-skill]. The log of harness.md §4.1 can do the same with real runs. Then the owner can decide T1 with data, as §12 asks. | harness.md §4.1 "The recall log"; §1 eval case "Applicable instruction" |
| T5 | **For Notes, keep the ranked list of §6.1, and make the title a one-line hook that the model writes.** Each line holds the title, the names, and the status. The model opens the full Note by id. | This is the `MEMORY.md` pattern: one line for each entry, a size cap, and the full file on demand [CC-mem], [A-mem]. Letta MemFS uses `name` and `description` the same way [Letta-memfs]. A Note is model-written prose, so a model-written title adds no new author. | memory.md §6.1 |
| T6 | **Index a Note title and its names as their own targets, and also index the body statements.** The name lookup keeps `pg_trgm` on the names. Code Mode search over Notes runs on the title, the names, and the statements. | Zep embeds the entity name apart from the summary, and it searches facts on their own [Zep], [Graphiti]. The user's own words in the header are the best name target (memory.md §3.2). | memory.md §6.2 step 1; §13 step 4 |
| T7 | **Keep valid time and record time apart on the `links` table.** Add the time at which Alfred recorded the row and the time at which it closed it, next to `valid_from` and `valid_to`. Or state that the version time of the cited statement gives the record time. | Graphiti keeps `valid_at` and `invalid_at` (truth) apart from `expired_at` (transaction time), and never deletes an edge [Graphiti]. memory.md §3.3 rule 5 already says "Valid time decides a conflict, and received time orders the work." Today the `links` row has only valid time. | memory.md §6.2 "The link index"; §3.3 rule 5 |
| T8 | **Keep hybrid recall in Postgres: pgvector, `tsvector`, and `pg_trgm`, joined by RRF.** | Zep uses cosine, BM25, and graph search, with RRF as one reranker [Zep]. mem0 joins semantic, BM25, and entity signals [Mem0-v3]. MemGPT used Postgres and pgvector for archival memory [MemGPT]. This is what harness.md §4.1 already settled. No graph database is needed. | harness.md §4.1 "The matchers" |

### 5.2 Do not take

| # | Do not take | Why | Maps to |
| --- | --- | --- | --- |
| N1 | **A title that replaces the body in the index, or that is the only text that the selection step reads.** | LongMemEval measured a large drop when a summary or keyphrase replaced the body [LME]. Selection must read the user's words, because only the user's words carry the rule (memory.md §5.3). | harness.md §4.1 "The pack"; §4 pass 2 |
| N2 | **A gate where the model sees only short lines and must decide to open the rest.** Keep the wide recall of harness.md §4.1, and put the full text in the pack when it fits. | A model can skip its memory [A-mem]. A skipped entry leaves no trace. Cursor and Claude Code both need troubleshooting pages for this [Cur-2025], [CC-skill]. Harness.md worst error 4 is "a run judges without what the owner already said". | harness.md §1 worst error 4; §4.1 |
| N3 | **Glob or tag triggers for an Instruction** (Cursor "Auto Attached", Windsurf "Glob"). | A trigger in code turns a fact into a verdict, which principle 4 forbids. harness.md §4.1 already rejects a tag for a workflow: "Stop telling me about Ben Book" names no workflow. | harness.md §4.1 "Why code does not tag" |
| N4 | **A description that the user must write** (the Cursor and Windsurf pattern). | Alfred saves an Instruction from chat and never asks for a confirmation of it (memory.md §5.3). A required field adds a step that the user does not want. The model writes the line, and the user can edit it (T3). | memory.md §5.3 |
| N5 | **Every Instruction always in context** (Letta blocks, CLAUDE.md, Always rules). | It does not scale with the count of Instructions, and an incorrect entry "can be carried into every session" [A-mem]. harness.md decision 3 says that standing instructions are found, not all put into the prompt. The user Note stays the one always-on block. | harness.md §2 decision 3; memory.md §6.1 |
| N6 | **ADD-only memory where the rank must show the current fact** (mem0 v3). | Alfred keeps a statement id across versions, and a changed value supersedes the old statement with a link (memory.md §3.2). Two live facts with no link make the reader guess which one holds. mem0 accepts this cost for speed [Mem0-v3]. | memory.md §3.2 "The identity of a statement" |
| N7 | **A memory that changes with no visible version** (ChatGPT "chat history", "the last write wins" in Letta blocks, the Claude memory tool). | Alfred never erases the history (memory.md §3.2), and the user needs to see why a run did what it did. | memory.md §3.2 "The version" |
| N8 | **A graph database** (Zep and Graphiti need Neo4j, FalkorDB, Neptune, or Relate). | Alfred is Postgres only. The `links` table and a recursive query give the same history and hierarchy (memory.md §6.2). | memory.md §6.2 |
| N9 | **The index line as evidence, or as a statement in a Note.** | It is Alfred's output. Principle 5 says that Alfred's output is never evidence of what the user wants. | memory.md §3.3 rule 4; harness.md §4 author tier |

### 5.3 Are the "applies when" line and the owner's title the same mechanism?

**They are the same mechanism, with a different content.** Both are a short text, separate from the body, that the index uses as an extra key. The difference is what the text says:

- A **title** names the subject: "Emoji rule". It helps the model and the user scan a list. It does little for recall, because the query is the job of the run ("write the morning briefing"), not the subject of the rule.
- An **"applies when" line** names the situations in which the rule holds: "any prose that Alfred writes". It is a target for the job of the run, which is what the vector matcher compares with.

Cursor, Windsurf, and Claude Code skills join the two in one field: "What the skill does and when to use it" [CC-skill]. **Recommendation: one field, not two.** Make it a short line in the shape "what it is; when it applies". The first words act as the title in a list. The rest is the "applies when" part for the index. This settles harness.md §12 and the owner's idea with one mechanism.

### 5.4 How a title can exist when an Instruction stays in the user's words

The Instruction is the user's words, and Alfred never rewrites it (memory.md §5.3). The index line is a different object with a different author. These rules keep the two apart:

1. **The line is a separate column on the `instructions` row,** with its own producer (the model and the deployed commit). The `value` column keeps the user's words with no change. Today the table has no such column (`packages/db/src/schema/memory.ts`).
2. **The model writes the line at save.** It writes it again when the user edits the Instruction, because a new row supersedes the old one (`supersedes_id`).
3. **The user can see and edit the line** on the memory page (T3). A user edit replaces the model line, and the producer changes to the user.
4. **The index uses the line. A run does not read it as the rule.** The pack shows the user's words. In the over-budget case of harness.md §4.1, the preview stays in the user's words with its id. If the preview also shows the line, it carries a mark such as "Alfred's label". Selection always reads the user's words before it judges.
5. **The line is never a filter.** No code drops an Instruction because of its line. Recall stays wide, and the model judges (principle 4).

**The risk that stays.** A model-written line can be wrong, for example too narrow ("applies to chat") for a rule that the user meant for all prose. The body is still in the index (T2), and the other matchers still run, so a wrong line can add a recall but cannot remove one. The recall log (T4) shows when an Instruction came in only through its line, or failed to come in. The owner can then decide harness.md §12 with that data.

## 6. Sources

All reads were on 2026-12-07.

| Key | URL | Date of the source |
| --- | --- | --- |
| [A-mem] | https://www.anthropic.com/research/components-of-agent-memory | 2026-11-06 |
| [A-tool] | https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool (docs.claude.com redirects here) | no date on the page |
| [CC-mem] | https://code.claude.com/docs/en/memory | no date on the page |
| [CC-skill] | https://code.claude.com/docs/en/skills | no date on the page |
| [CC-local] | `~/.claude/projects/-Users-yash-Developer-self-alfred/memory/` (local files) | read 2026-12-07 |
| [A-ctx] | https://www.anthropic.com/news/contextual-retrieval | 2024-09-19 |
| [Cur-2025] | https://web.archive.org/web/20250630061644/https://docs.cursor.com/context/rules | snapshot 2025-06-30 |
| [Cur-mem-2025] | https://web.archive.org/web/20250716111642/https://docs.cursor.com/context/memories | snapshot 2025-07-16 |
| [Grok-rules] | https://docs.grok.com/build/agents-window/rules (cursor.com/docs/context/rules and cursor.com/docs/context/memories redirect here with HTTP 308) | no date on the page |
| [Cur-log] | https://cursor.com/changelog | newest entry 2026-12-07 |
| [WS-2025] | https://web.archive.org/web/20250922020721/https://docs.windsurf.com/windsurf/cascade/memories | snapshot 2025-09-22 |
| [Devin-rules] | https://docs.devin.ai/desktop/cascade/memories (docs.windsurf.com redirects here with HTTP 307) | no date on the page |
| [OAI-help] | https://help.openai.com/en/articles/8590148-memory-faq | "Updated: 5 days ago" on 2026-12-07 |
| [OAI-blog] | https://openai.com/index/memory-and-new-controls-for-chatgpt/ | 2024-02-13; updates 2024-09-05, 2025-04-10, 2025-06-03 |
| [Letta-blocks] | https://docs.letta.com/guides/agents/memory-blocks | no date on the page |
| [Letta-arch] | https://docs.letta.com/guides/agents/archival-memory | no date on the page |
| [Letta-memfs] | https://docs.letta.com/letta-code/memfs | no date on the page |
| [MemGPT] | https://arxiv.org/abs/2310.08560 and https://arxiv.org/html/2310.08560v2 | v1 2023-10-12; v2 2024-02-12 |
| [Mem0-paper] | https://arxiv.org/html/2504.19413 | v1 2025-04-28 |
| [Mem0-how] | https://docs.mem0.ai/core-concepts/how-it-works | no date on the page |
| [Mem0-add] | https://docs.mem0.ai/core-concepts/memory-operations/add | no date on the page |
| [Mem0-v3] | https://docs.mem0.ai/migration/oss-v2-to-v3 | no date on the page |
| [Mem0-hist] | https://docs.mem0.ai/api-reference/memory/history-memory | no date on the page |
| [Zep] | https://arxiv.org/html/2501.13956 | v1 2025-01-20 |
| [Graphiti] | https://github.com/getzep/graphiti, `graphiti_core/edges.py`, `graphiti_core/nodes.py` | `main` at `736cc2a1bf`, 2026-12-01 |
| [LME] | https://arxiv.org/html/2410.10813 | v2 2025-03-04 |
| [D2Q] | https://arxiv.org/abs/1904.08375 | v2 2019-09-25 |

### 6.1 Gaps

- **Cursor.** cursor.com/docs now redirects to Grok Build docs. The current page uses new names for the rule types and does not mention Memories. The four names in this file (Always, Auto Attached, Agent Requested, Manual) come from a Wayback snapshot of 2025-06-30. I found no first-party page that gives the shape of a Cursor Memory, how one is selected, or the date when Memories left the docs.
- **Windsurf.** docs.windsurf.com now redirects to Devin docs, which do not cover memories. The memory text comes from a Wayback snapshot of 2025-09-22. A later snapshot (2025-12-06) returned HTTP 429. The shape of a Windsurf memory and its retrieval method are not documented.
- **ChatGPT.** OpenAI does not say what is in the prompt by default, how it finds a past chat, or which plans have "version history".
- **Claude Code auto memory.** The docs name the `type` and `modified` frontmatter only. The `name` and `description` fields come from local files, not from the docs.
- **mem0.** The v3 migration page gives no date for the ADD-only change. The docs index (https://docs.mem0.ai/llms.txt) says that the "Add" page explains how `add()` "resolves conflicts", but the body of that page describes ADD-only.
- **Doc2Query.** I read only the abstract. The numbers are in the full paper.
- **MemGPT Table 3** (conversation opener) did not label which rows are MemGPT in the fetched text, so this file does not use it.
