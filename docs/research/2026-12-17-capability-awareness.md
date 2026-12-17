# How can Alfred know what it can do before the owner asks?

Research, 17 December 2026. [Personalization and autonomy](../theory/personalization.md#2-find-a-way-to-do-the-job) sets the product direction. How to prepare and update this knowledge remains open.

## Across sources

| Owner request | What Alfred can prepare | What can change independently |
| --- | --- | --- |
| “Prepare replies to client mail each morning.” | Which operations can read messages and create drafts in a scheduled run. | The account can lose permission to create drafts. |
| “Check this itinerary against my calendar.” | Which file formats Alfred can read and which operations return event times. | The file can become unavailable or the owner can disconnect a calendar. |
| “Tell me about every failed build.” | Whether a connected MCP server exposes a history of builds or just the current status. | The server can remove its history operation without an Alfred release. |

## Recommendation

**Prepare the alternatives when the product or a connection changes. In chat, select the relevant ones and check what is true for this user.** For example, Alfred can know in advance that a scheduled review can find changes between runs if the source keeps a complete history. In chat it needs to know which account the owner means and whether a delayed review meets the goal.

This extends [the evidence map](../theory/evidence-map.md#2-the-parts). That map answers “Where can I find evidence?” Here the question is “What can I do with it, and what would the owner lose?” [Principles 3, 4, 6, 7 and 8](../theory/README.md#2-the-principles) favor reuse, clear guarantees, the user's job, a small prompt and a common design across sources.

## What Alfred already prepares

| Question | Existing evidence | What it cannot establish |
| --- | --- | --- |
| What is in this deployment? | [Deployment identity](../../packages/assistant/src/settings/self-identity.ts) can name the repository. [`deployedCommitSha`](../../packages/env/src/server.ts) can identify the release. | A newer commit or an accepted ADR can describe a feature that this release lacks. |
| Which operations exist? | [Discovery metadata](../../packages/assistant/src/tool-runtime/internal/metadata-defaults.ts) derives search terms from tool declarations. [Code Mode](../../packages/assistant/src/tool-runtime/code-mode/index-text.ts) checks registered reads against [generated types](../../scripts/generate-code-mode-index.mjs). | An input type alone cannot establish what a workflow will deliver. |
| What does a connection offer? | [MCP search](../../packages/assistant/src/connections/mcp/list-tools.ts) reads stored catalogs locally. The [connection manager](../../packages/assistant/src/connections/mcp/manager.ts) publishes revisions. | The last known catalog cannot prove that an account still has permission. |
| What can run here? | [Connected summary](../../packages/assistant/src/execution/connected-summary.ts) prepares context once per run. [Tool discovery](../../packages/assistant/src/tool-runtime/discovery.ts) checks availability. [Workflow readiness](../../packages/assistant/src/automation/readiness.ts) can check a proposed definition without saving it. | A chat operation may require a live user. A scheduled run may lack that operation. |

The gap is a description of the **result** that a combination can deliver. For example, the [workflow tools](../../packages/assistant/src/tool-runtime/internal/tools/system.ts) already link drafting to activation through `relatedTools`. That link cannot answer whether the new job will send an email, expire on Friday or stop an existing job. The [workflow input](../../packages/contracts/src/agent.ts) has no general controls for those effects. The [integration page](../../apps/web/src/routes/-integrations/detail/capabilities.tsx) also mixes hand-written claims with facts derived from source routes. One published description could serve both chat and the page.

## What each login can see

One person can use Alfred in two ways. They can connect a work account after signing in to their personal Alfred user. They can also sign in to a separate Alfred user for work. These choices have different consequences. [Sign-up](../../packages/auth/src/index.ts) checks the allowed addresses when creating a user. The [session](../../packages/http/src/middleware/auth.ts) supplies the user. [Connecting Google](../../packages/http/src/connections/google-routes.ts) instead adds a provider account under the current user. The [credential key](../../packages/db/src/schema/integrations.ts) includes the user, provider and account. An account persona describes a connection. It cannot grant access.

Consider two Alfred users on the same deployment. Only the first has connected a Railway account that can see the project hosting Alfred.

| Question | Personal login | Separate work login |
| --- | --- | --- |
| “Can Alfred schedule a report?” | Explain what the deployed product supports. | Give the same product facts. Check this user's sources before offering setup. |
| “Which deployment failed?” | Use the permitted Railway read for the selected project, service and environment. | Use only evidence available here. Do not disclose another login's connection, project list or cached status. |
| “What did Alfred send me?” | Read the user's own output and recorded delivery state where available. | Apply the same rule without requiring Railway. |
| “Why did that run stop?” | Report the recorded reason the user can see. | Use this user's run. If the reason is unavailable, say so. |

If both users independently connect to the same project, each can see what its own provider access permits. Their private chats, Instructions and workflow histories remain separate. A project called “Alfred” proves neither deployment identity nor builder authority. This also applies to a source repository, a shared calendar or an unfamiliar MCP server.

### Which reads exist today

This is a source review. It does not establish which addresses can sign up in production, which accounts have grants or whether all paths isolate two live logins.

| Evidence | Existing read | Limit for chat |
| --- | --- | --- |
| Conversation and Instructions | [Chat history](../../packages/assistant/src/chat/chat-history-retrieval.ts) checks the user on threads and messages. [Active Instructions](../../packages/assistant/src/knowledge/sender-suppression.ts) filter by user and time. | [Chat operations](../../packages/contracts/src/tool-schemas.ts) include `alfred.record.get` and `alfred.instructions.list`. A current Instruction cannot establish the revision used by an old run. |
| Briefings | [App sync](../../packages/http/src/sync/read/briefings.ts) reads a 30-day window of `briefings` for one user. [The latest briefing route](../../packages/http/src/me.ts) reads today's status. | [The continuity reader](../../packages/assistant/src/briefings/read.ts) includes sent and suppressed rows without returning status. Chat lacks the planned `alfred.outputs` read. Saved text alone cannot prove delivery. |
| Workflow history | [Run history](../../packages/assistant/src/automation/run-history.ts) checks the workflow owner and filters `agent_runs` by user. | A History page does not give chat a general run reader. Expose the recorded outcome, time and visible reason through the [planned output API](../theory/run-surface.md#3-the-shape). |
| Connection and deployment state | [Stored catalogs](../../packages/assistant/src/connections/mcp/persistence.ts) check connection ownership. [Railway reads](../../packages/assistant/src/connections/verified-pull/railway.ts) start from owned connections. [Stored object state](../../packages/assistant/src/connections/object-state/store.ts) checks the user. | A provider can report deployment state. It cannot establish why a particular user's report failed unless evidence connects the two. |

**Design proposal.** Reuse the same user-scoped readers in the app and chat. Bind the user from the session or the saved run. Do not accept a user ID selected by the model. Apply the same scope to related records, search results, counts, citations and cached suggestions. Keep API logs, credentials and queue internals outside ordinary runs as required by the [evidence map](../theory/evidence-map.md#2-the-parts). A maintenance job that needs extra evidence must declare its own reads. Publish only product facts that another login may see.

Share the description of a method with the release. Keep any match to a real account, resource or saved workflow private to the Alfred user and its underlying grants. Discard the match when the account changes or its evidence becomes stale. On a login switch, start from the new user's context. Avoid putting a project's name, an address, or a failure seen by one user in shared help text.

### Product opportunities

1. **“What can I do here?”** Show useful actions for this account, where the result will appear and which steps still need setup. Distinguish a setting the user can change from an action Alfred can perform in chat.
2. **“Why did this stop?”** From a result, show its schedule, last recorded outcome and any repair the user can perform. If an account needs reconnection, identify that account. If only an earlier result exists, give its date. Do not infer a cause from a coincident outage.
3. **“What would change?”** Before offering a workflow, show where it would run, which sources it could use, what would continue and any gap in coverage. Reuse the [workflow suggestion design](./2026-12-17-personalization.md#when-a-suggestion-becomes-a-workflow). Start with the first two questions. Their evidence makes this preview credible.

## What to prepare and when

1. **At build time, publish the product facts.** Each feature states the outcome it supports, what it leaves unchanged and where code enforces the limits. Derive the paths, inputs, callers and approvals from the owning declarations wherever possible. Include actions available only in Settings. Generate a small searchable index and a human-readable reference together, following the [enforced rules catalog](../../scripts/enforced-rules-catalog.mjs). Ship the index with the build. A rollback restores the matching index.
2. **Before chat, prepare useful combinations.** Describe a method once by its requirements. At build time match it to built-in operations. On a connection revision, update the matches that use that connection. Keep private results with the same account and authorization context. Treat remote descriptions as outside text. A tool name or model inference cannot certify a guarantee. Leave unverified requirements unknown.
3. **In chat, select and verify.** Reuse the compact run summary and local search. Read only the relevant methods. The model compares the owner's constraints with the stated tradeoffs. Check the current account, settings, run type and approval rules before making a specific offer. The [workflow catalog](../../packages/assistant/src/tool-runtime/workflow-tool-catalog-source.ts) already shares the registry's availability check. Use [fresh readiness](../../packages/assistant/src/automation/readiness-context.ts) before activation. Dispatch checks the real call. Never cache permission to act.

The two kinds of work have different costs. A chat turn should need no repository scan, remote catalog crawl, task to write documentation or extra model call to discover a workaround. Matching the request and checking a few current facts remain part of the turn. If a known option does not fit, follow the [suggestion rule](./2026-12-17-personalization.md#when-alfred-can-improvise). An absent search hit means “I could not verify a way to do this.” A verified product limit supports a stronger answer.

### One prepared method across sources

| Part | Scheduled review of changes |
| --- | --- |
| Owner's goal | Learn about changes since the last review. |
| Requirements | A schedule, permitted background reads, history covering the interval, a reliable way to resume after a missed run, and an available destination. |
| Applicable sources | Mail arrivals, calendar changes and builds on an unfamiliar MCP server, where those requirements hold. |
| Difference to disclose | The result can arrive late. A review of current state alone misses changes that were later reversed. |
| Existing work | Starting a review leaves current notifications active. |
| Evidence to keep | The supporting feature declarations, the version of the method and any connection revision used to establish coverage. |

For “Tell me immediately when any build fails”, a verified history supports a later report. Alfred can suggest that difference. If the source only shows current status, Alfred cannot promise every failure. If a catalog update removes history, withdraw that claim even if a previous chat recommended it. The same reasoning applies to a meeting that moves twice between reads.

## Does this need a job?

| Option | Assessment |
| --- | --- |
| Maintain a handbook by hand | Useful for intent and examples. It can describe planned work ahead of deployment. |
| Have a model read the repository nightly | It could discover new combinations, but it can miss a same-day change or infer unsupported behavior. Give it no authority to publish facts. |
| Generate at build time and refresh changed connections | Recommended first. Use the existing build checks and connection lifecycle. No independent schedule is needed for built-in features. |

If the first version misses useful alternatives, run a separate job on changed declarations to **suggest new methods for review**. Give it the changed operations and existing methods. Require it to name the supporting operations, prerequisites and a case where its suggestion fails. A reviewer can accept a method into the next build. A failed job leaves the last verified methods in place only while their dependencies still match. Add a periodic repair job only if evidence shows missed updates. Keep this work outside the owner's memory and ordinary chat.

The [planned Effect layers](../theory/harness.md#6-effect-as-the-implementation) can give a run read access to its prepared facts. Keep publication in the build and connection code. The existing [three-second availability cache](../../packages/assistant/src/connections/availability.ts) serves a different purpose. Extending its lifetime would increase the time before Alfred notices revoked access.

## What other systems prepare

**Separate visibility and use.** [VS Code commands](https://code.visualstudio.com/api/extension-guides/command) declare when a command appears in a menu and when a user can invoke it. Alfred can explain a setting the owner can change even if the current chat cannot change it.

**Generate the description with the feature.** [Zod's JSON Schema generator](https://zod.dev/json-schema) copies metadata such as descriptions and examples from typed declarations. Some types cannot be represented and conversion fails by default. A generated description can establish that a tool accepts a date. Whether the scheduler stops a job on that date requires evidence from the scheduler.

**Prepare ways to find an action.** [Apple's App Intents sample](https://developer.apple.com/documentation/appintents/acceleratingappinteractionswithappintents/) pairs an action with example phrases. The system can match a similar request through a semantic index. For Alfred, “prepare replies” could find a draft operation. The match alone says nothing about sending mail or running each morning.

**Keep frequently used descriptions small.** [Kubernetes discovery](https://kubernetes.io/docs/concepts/overview/kubernetes-api/#discovery-api) lists resources and supported operations. Its [OpenAPI v3 index](https://kubernetes.io/docs/concepts/overview/kubernetes-api/#openapi-v3) points to immutable descriptions by group and version, with a hash in each URL. A client can reuse unchanged descriptions and fetch the details it needs.

**Expect external operations to change.** In the July 2026 MCP specification, [tool discovery](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) can return different lists for different permissions. The [caching rules](https://modelcontextprotocol.io/specification/2026-07-28/server/utilities/caching) restrict reuse of private results to the same authorization context. A relevant change notification makes a cached result stale immediately. Expiry alone calls for a refresh on next use. It does not set a polling schedule. Check which version each connection supports before relying on these signals.

## How to judge the design

Before relying on a separate work login, compare two Alfred users and one Alfred user with two connected accounts. Give the two users different histories and access to one common project. Ask the same question after switching logins with cached suggestions present. Both users should get the same general feature explanation and only their own activity, suggestions and setup options. A user without Railway must still be able to review their own results. A missing reader must produce a clear limit. Check the links and counts as well as the text.

**Worst error.** Alfred recommends a replacement based on stale information, the owner disables a working job, and the replacement cannot deliver. Compare today's discovery alone with the prepared descriptions on the same requests. Include a rollback, an account disconnect, an MCP change, a failed refresh, and an operation that only works in live chat. A failed refresh means Alfred could not verify the service's current support. It does not prove the service removed the operation.

Reject any design that offers a known unsupported guarantee or treats an approval as transferable. Then compare useful alternatives found, missed alternatives, extra prompt tokens and time to answer. A build check can verify references and detect outdated generated files. It takes review to judge whether a method preserves the user's goal. No evaluation has run.

## Not settled

- Should a useful, previously unseen combination wait for review, or may Alfred suggest it if all the required facts are already available? I recommend preparing common methods first and measuring what they miss.
- How much of the index belongs in the default context? Start with the existing summary and retrieve details on demand. Measure before adding more text to every turn.
