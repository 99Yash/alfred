---
status: accepted
---
# ADR-0136 — An effect that outlives the turn or carries data out needs the owner's authority

**Status.** Accepted. Decision 1 built (#1888). Decision 3 built (#1892). Decision 4 built (#1885), with a cap that is not measured yet. Decision 5 partly built: an unpinned built-in read has no class (#1886), and some built-in servers have pins (the current list is in amendment 2026-12-27); the egress field is not built. Decision 2 partly built (#1893, amendment 2026-12-28): the effect groups, and the limit on the sub-agents of a workflow. Owner decision, 2026-12-01. Amendment 2026-12-05: the owner approves a workflow's high-risk tools on its activation card. Amendment 2026-12-06: how the registry declares decision 3, and which tools it covers. Amendment 2026-12-28: how the code holds decision 2, and what waits. The owner accepted the agent's recommendation on each of the five `Decide:` issues of the 2026-11-22 security audit: #1888, #1893, #1892, #1885, and #1886. The owner asked for a robust build, not a fast one.

Amends: [ADR-0017](./ADR-0017-skills-workflows-skills-are-markdown-workflows.md) (who may change a live skill body), [ADR-0040](./ADR-0040-m13-phase-4-brief-only-execution-ping-pong.md) decision 5 (`system.*` is autonomous), [ADR-0069](./ADR-0069-high-risktier-tools-always-confirm-a-hard.md) amendment 2026-10-24 (Full Autonomy), [ADR-0076](./ADR-0076-system-fetch-url-is-an-autonomous-arbitrary-url.md) alternative (c) (a fetch cap), [ADR-0096](./ADR-0096-a-read-only-mcp-surface-downgrades-structurally.md) (built-in read classes), and [ADR-0130](./ADR-0130-chat-reads-ask-only-for-secrets-with-one-size-rule-and-discovery-in-the-sandbox.md) decisions 1, 2, and 3 and amendment (a). Uses: [ADR-0132](./ADR-0132-a-follow-up-is-a-proposal-that-carries-its-action.md) (a proposal carries its action).

## Why

- **The audit found five paths with no person in the loop.** On each path, one run holds untrusted input, private data, and an outbound or lasting action. Meta's "Agents Rule of Two" says that these three together need a fresh context or a human. The audit's research note is not in the repo; each issue quotes the part that applies.
- **The next product direction makes each path wider.** The owner wants the Pro chat tier to do different work, and wants runs to load skills, also skills from public registries ([chat-tiers-and-skills research](../research/chat-tiers-and-skills-2026-12-01.md)). A loaded skill is third-party text that acts as an instruction. So these decisions come before any run loads a skill.

## The rule under the five decisions

**An effect that outlives the turn, or that sends data to a third party, needs an authority that the owner gave.** The authority is one of three: the owner's own words, an approval card, or a declaration on a revision that the owner approved. Third-party text never gives this authority, also when a run read it under a confirmed read. This extends the actor and authority rule of [ADR-0115](./ADR-0115-every-state-change-names-its-actor-and-authority.md) from writes to egress.

## Decisions

### 1. A skill body from a model is a proposal (#1888)

- A Learn run or a documentation run stores its new body as a pending revision. `skills.current_revision_id` moves only when the owner accepts the diff.
- The same rule applies to every skill body that a model writes: a skill that Alfred saves from a pattern, and a skill that Alfred copies from an outside registry. A copied skill also stores its source.
- A manual edit by the owner commits at once. It is the owner's own words.
- The next Learn run reads only accepted revisions as "directives the user already approved".

Reason: principle 5. Only what the user did is evidence. Retrieved mail can hold a stranger's line, and a stranger's line must not become a live directive.

### 2. A background run holds only the outward capabilities its revision declares (#1893)

- **Each `system.*` tool declares its effect group.** The groups are `internal` (time, scratch, tool search, reads of Alfred's own stores) and `outward` (an outbound request, such as `fetch_url` and `web_search`, or a lasting change to the owner's state, such as the todo writes). The registry types make a new `system` tool choose a group, with `satisfies`.
- **A workflow revision lists the outward capabilities that it uses,** in the same way as it lists integrations. The authoring step proposes the list, and the activation card shows it. The allowlist check no longer skips `system.*` tools of the `outward` group.
- **After a background run reads third-party content, each outward or mutating call becomes a proposal** ([ADR-0132](./ADR-0132-a-follow-up-is-a-proposal-that-carries-its-action.md)). This applies also under `autonomy`.
- **Existing revisions hold no outward capability.** For each active workflow that used one, Alfred proposes a new revision with the list, and the owner approves it. This is the agent's proposal for the migration. The owner reviews it with this page.

### 3. Full Autonomy waives a card only for an effect that ends with the thread (#1892)

The amendment of 2026-12-06 replaces the mechanism below: a `lifetime` field, not the `confirm` arm and the effect group.

- `system.activate_workflow` moves to the `confirm` staging arm. Full Autonomy cannot waive it.
- The rule is general, not a per-tool exception: a tool whose effect outlives the thread keeps its card under Full Autonomy. The registry declares this with the effect group of decision 2.
- Under Full Autonomy, an `mcp.call` on a descriptor that no authority confirmed (no owner review, no code pin, no read-only resource) still asks.

Reason: Full Autonomy is a choice for one thread. An activated workflow runs after the thread ends, and its brief counts as the user's words for URL provenance.

### 4. `system.fetch_url` has a cap per run and no repeat (#1885)

- A run fetches at most a fixed number of URLs. A run does not fetch the same URL twice.
- The counter is on the run (the `ToolExecuteContext` seam that ADR-0076 names). It counts every call, also the calls inside one `system.code_run` script.
- The cap is part of the run budget ([core-agent.md §9](../theory/core-agent.md#9-not-settled)). Its value is set at build time, from the fetch counts of real research runs, so that a real research run does not hit it.

Limit: the cap reduces the bandwidth of the channel. It does not close it.

### 5. A read that sends its arguments to a third party is an egress read (#1886)

- **A built-in read tool gets its class from a code pin, not from the integration default.** A descriptor with no pin has no class and asks. On 2026-12-01, only Google and GitHub had pins (`connections/mcp/built-in-tool-pins.ts`). Amendment 2026-12-27 gives the current list. The build adds pins for the read tools of each other built-in server (Linear, Notion, Sentry, ClickUp, Railway, Polylane), and does not pin a tool that fetches a URL from its arguments, such as Linear `extract_images` and `get_attachment`.
- **The owner's review form for a server that the owner added gets an egress field.** It states "the arguments go to <host>". An egress read asks under `gated`, in the same way as a `secret` read.
- **The premise of ADR-0130 decision 3 is corrected.** Writes are not the only path out. An egress read is another path.

## Consequences

- **More cards for a short time.** Until the build pins the read tools of each built-in server, unpinned reads on those servers ask under `gated`. Approval fatigue was the reason for ADR-0130, so each pin set lands with the change that removes the default.
- **More proposals from background runs.** A workflow that reads mail and then fetches a link makes a proposal, not a fetch.
- **The Pro tier and skill loading build on this.** A run that loads a skill from an outside registry is a run with untrusted instructions. Decisions 2 to 5 bound what that run can do without the owner. Decision 1 bounds what it can save.

## Order of work

1. Decision 3 (the `lifetime` field, and the MCP case; amendment 2026-12-06). Built (#1892).
2. Decision 5, one built-in server at a time: the pins first, then the removal of the default for that server.
   - Built (#1886): the default is gone for every built-in at once, because the change asks for no new card in production. A default reached only a read-only endpoint with no pin. GitHub's default was `secret`, so its unpinned reads already asked. Linear has no connection in production. `BUILT_IN_EGRESS_READS` holds Linear `extract_images` and `get_attachment`, and the drift tool never pins them.
   - A Linear pin binds the read route. `builtInPinnable` is the one rule for the gate and the drift tool. It refuses a name in `BUILT_IN_SECRET_READS` or `BUILT_IN_EGRESS_READS`, and for Linear a tool that the revision does not route to `/mcp/readonly`.
   - The drift tool keeps the Linear pins when the read side dropped. It reports the fault and does not mark the pins gone, because an outage is not a removal (ADR-0130 amendment (h), decision 2).
   - The trade-off of the first connect: the default goes before the Linear pins land. When the owner first connects Linear, each Linear read under `gated` shows a card until a deploy carries the pins from that catalog. This change accepts these cards. The other order would need a stored Linear catalog, and production has no Linear connection.
   - Not built: the Linear pins (the drift tool writes them from the first stored Linear catalog), the pins of the other built-in servers with none (amendment 2026-12-27 lists them), and the egress field on the owner's review.
3. Decision 4 (the counter on the run). Built (#1885).
   - An admitted fetch marks its own staging row, so a restart or another worker reads the same count. The parallel reads of one script take their slots one at a time.
   - A chat turn is one run, so the budget starts again on each turn.
   - A workflow run and its sub-agents share one cap. A sub-agent of a chat turn has its own cap, because research needs more pages (owner, 2026-12-28). The repeat rule stays on each run, because a sub-agent cannot see a page that another run read.
   - The cap is 24. It is a first value, because the counts of real research runs do not exist yet.
4. Decision 1 (pending skill revisions and the accept step on the skills page). Built (#1888).
   - `decideSkillRevision` is the only writer of `skills.current_revision_id`. It takes a revision id and never a body. A run can only call `proposeSkillRevision`.
   - The documentation run starts when the owner accepts the Learn body, because it extends only an accepted body. So one Learn can ask the owner two times (owner, 2026-12-28). A Learn proposal sends no email, so the skills list shows a Review mark.
   - An accept fails when another body went live after the proposal. A newer proposal closes an older one, but a documented body never closes a Learn body that waits.
   - A `documented` body that was live before this change stays live.
   - No editor for a manual edit exists yet. When one exists, its save commits at once.
5. Decision 2 (effect groups, the revision capability list, the migration proposals, and the proposal after third-party content). It is the largest. Decision 3 does not use its effect group (amendment 2026-12-06).
   - Built (#1893): the effect groups, and the outward limit on the sub-agents of a workflow (amendment 2026-12-28).
   - Not built: the proposal after third-party content and the migration proposals (both need ADR-0132, #1853), and the approval of high-risk descriptors on the revision.

Each slice states its worst error and its eval or gate before it builds (principle 1, [ADR-0133](./ADR-0133-evals-carry-the-product-direction-langfuse.md)).

## Not settled

- **The value of the fetch cap.** The code uses 24 as a first value. The settled value waits on fetch counts from real research runs.
- **The theory page for skills.** Decision 1 is the first rule of it. The rest (which skills load in a run, the built-in set, the outside registries) waits on the theory work for the Pro tier.

## Amendment 2026-12-05: the owner approves a workflow's high-risk tools on its activation card

Owner decision, 2026-12-05 ([harness.md](../theory/harness.md) decision 23). A background run must reach every integration at run time. But a read that no authority confirmed asks under `gated`, and a background run has nobody to approve the card. So decision 2 grows:

- **The revision lists the high-risk tools that it uses, with the descriptor hash of each.** A tool is high risk when no existing authority confirms it for a background run: an MCP read with no code pin, no read-only resource, and no owner review; a `secret` read; an egress read (decision 5); or an outward `system` capability.
- **The activation card shows these tools and asks for one approval.** Code marks the tools, and the model writes one line for each: what it does and why the workflow uses it. Code supplies the risk as a fact.
- **The approval is a declaration on an approved revision,** which is one of the three authorities of this ADR. It applies only to runs of that revision. A changed descriptor ends it for that tool.
- **A run does not call a high-risk tool that its revision did not approve.** It continues without the tool and makes a proposal (ADR-0132) to add it.
- **Writes do not change.** After third-party content, a write is still a proposal.

The rejection of trust in `readOnlyHint` alone (ADR-0130, 2026-11-13) stays. The owner's approval on the card is the authority, not the hint.

## Amendment 2026-12-06: each tool declares its lifetime, and a standing instruction keeps its card

Owner decisions, 2026-12-06, at the build of decision 3 (#1892). They replace the mechanism of decision 3. The rule does not change.

- **The registry declares a lifetime, not the effect group of decision 2.** Each tool states `lifetime: "thread" | "lasting"` (`ToolLifetime` in `tool-runtime/internal/registry.ts`). The field has no default, so the compiler makes a new tool choose. The `outward` group of decision 2 also holds `fetch_url` and the todo writes, whose effects end with the thread. So the group cannot carry this rule. Decision 2 adds its group later.
- **A `lasting` effect gives standing behavior after the thread.** Three tools are `lasting`: `system.activate_workflow`, `system.remember`, and `system.edit_instruction`. Triage reads a standing instruction after the thread. A sent mail, an invite, and a deploy are `thread`: nothing acts again after the thread, so Full Autonomy still waives their cards.
- **The owner's own words still store an instruction with no card** (ADR-0130 decision 2, amended 2026-11-23). Only the `high` branch asks, and Full Autonomy no longer waives that card.
- **`system.activate_workflow` stays on the `staged` arm.** Its `high` tier and its `lasting` lifetime give the card. The `confirm` arm would also ask for an instruction in the owner's own words, so one arm cannot serve all three tools.
- **The MCP case uses the same gate.** `mcp.call` declares `resolveDescriptorConfirmed`. An owner review of the exact descriptor, a code pin, or a read-only built-in resource with `readOnlyHint` confirms a descriptor. A review of an earlier descriptor confirms nothing.
- **The stored reason says why Full Autonomy keeps the card** (`fullAutonomyKeeps`: `lasting_effect` or `unconfirmed_descriptor`). The settings of such a card do not list Full Autonomy, so the model and the web do not offer a control that does not remove it.
- **A `lasting` tool must be able to ask.** `registerTool` refuses a `lasting` tool that can never stage a card.

## Alternatives rejected

- **#1888 option 2 (only user-authored evidence)** and **option 3 (a code check on new addresses):** they leave a stranger's directive possible with no owner review.
- **#1893 option 3 (plan, then execute):** it changes how every workflow run is written. Decisions 2 and 5 give most of its bound at a lower cost.
- **#1892 option 3 (Full Autonomy waives the activation card):** it lets a choice for one thread create lasting autonomy.
- **#1885 options 2 and 3 (rules by source or host):** they break the common "open the link in this mail" flow.
- **"Keep the current behavior" on each issue:** the Pro tier and skill loading make each residual larger.

## Amendment 2026-12-27: Railway and Sentry pin a reviewed list of reads

Owner decision, after the briefings of 2026-12-26 and 2026-12-27. The briefing named Railway and Sentry as services that it could read, but no tool of the two servers had a pin.

- **Code pins 13 Railway reads and 11 Sentry reads.** They give the state of the owner's services: deployments, domains, monitors, the bill, support threads, issues, releases and check-ins.
- **`BUILT_IN_REVIEWED_READS` names them, and `builtInPinnable` refuses any other tool of these servers.** The two catalogs are read-write. Railway marks `list-variables` and `get-bucket-credentials` as read-only, and both return secrets. So the drift tool cannot pin a tool that nobody reviewed.
- **The list limits code pins only.** Code does not confirm a read of variable values, credentials, raw logs, file content or transcripts. With no other authority, such a read asks in chat, and a background run cannot make it. The owner keeps the power of ADR-0130 amendment (a): a review of the exact descriptor as a `low`, `ordinary`, `structured` read lets a background run make that read.
- **An owner review wins over a pin for the tier and the effect, but not for the class and the output.** Code owns the class and the output of a pinned descriptor (ADR-0130 amendment (a)). A `high` review of a pinned read makes it ask. A `low` read review that marks the same descriptor `secret` or `binary` does not.
- **Sentry `search_issues` has no pin. It is in `BUILT_IN_EGRESS_READS`.** When Sentry rejects a query, the public source of the server can send that query to an external model, which suggests a fix. This occurs only when the server has a model provider. The source has a provider setting for the hosted server, but we could not confirm its live value. The tool can leave the list when Sentry's hosting terms exclude this path, or when the owner accepts it.
- **A read-only hint does not show where the arguments go.** The hint and the descriptor hash describe the tool, not the other recipients of its arguments. The public Sentry source shows no model call in the 11 pinned reads. We found no public source for the hosted Railway server, so this check was not possible there.
- **A changed descriptor still ends its pin** (decision 5). In the three months before this change, each pinned Railway read changed at most two times.

The current pin coverage of the built-in servers, 2026-12-27:

| Server | Code pins |
| --- | --- |
| Gmail, Calendar, Drive, Docs, Sheets, Slides | Yes |
| GitHub | Yes |
| Railway | 13 reads |
| Sentry | 11 reads |
| Linear | None. The drift tool writes them from the first stored catalog. |
| Notion, Polylane, ClickUp | None |

## Amendment 2026-12-28: a sub-agent of a workflow holds only the outward tools of its revision

How the code holds decision 2 (#1893). The rule does not change.

- **`SYSTEM_TOOL_EFFECT_GROUPS` gives each `system` tool its group** (`tool-runtime/internal/registry.ts`). It uses `satisfies`, so a new `system` tool does not compile without a group. The run's own output (artifacts) is `internal`, because every run holds it ([harness.md](../theory/harness.md) section 3.1).
- **A workflow run already had the limit.** Dispatch refuses each tool that is not in the `allowedTools` of its approved revision, also a `system` tool. The activation card shows the same list. So the revision needs no second list.
- **The sub-agent of a workflow did not have it.** It carried only the integration allowlist, which skips `system` tools. So a workflow that listed only `alfred.run.agents.spawn` could write a todo through its child. Now the child gets the outward tools that the revision of its parent lists. For any other outward tool, the tool does not exist in the child, and dispatch refuses the call with `not_allowed` and a reason.
- **The child always holds `integrations.web.search` and `integrations.web.fetch`.** [harness.md](../theory/harness.md) decision 28 puts them in every run, and it is later than decision 2. A revision has no way yet to say that it removed one.
- **The sub-agent of a chat turn has no limit from here.** A chat has no revision, and its outward tools are in its core.
- **A new authored revision does not get the web tools by default yet** (owner, 2026-12-28). It gets them only when the authoring step lists them. The default of decision 28 waits for the proposals of [ADR-0132](./ADR-0132-a-follow-up-is-a-proposal-that-carries-its-action.md) (#1853), because it adds an outbound path to each workflow. The same change lets a revision name the web tools that it removed.
- **A sub-agent will hold only the exact integration tools of its parent's revision** (owner, 2026-12-28). Not built. Today it gets each tool of its allowed integrations.
