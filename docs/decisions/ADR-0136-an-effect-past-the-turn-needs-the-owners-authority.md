---
status: accepted
---
# ADR-0136 — An effect that outlives the turn or carries data out needs the owner's authority

**Status.** Accepted; not built. Owner decision, 2026-12-01. Amendment 2026-12-05: the owner approves a workflow's high-risk tools on its activation card. The owner accepted the agent's recommendation on each of the five `Decide:` issues of the 2026-11-22 security audit: #1888, #1893, #1892, #1885, and #1886. The owner asked for a robust build, not a fast one.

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

- **A built-in read tool gets its class from a code pin, not from the integration default.** A descriptor with no pin has no class and asks. Today only Google and GitHub have pins (`connections/mcp/built-in-tool-pins.ts`). The build adds pins for the read tools of each other built-in server (Linear, Notion, Sentry, ClickUp, Railway, Polylane), and does not pin a tool that fetches a URL from its arguments, such as Linear `extract_images` and `get_attachment`.
- **The owner's review form for a server that the owner added gets an egress field.** It states "the arguments go to <host>". An egress read asks under `gated`, in the same way as a `secret` read.
- **The premise of ADR-0130 decision 3 is corrected.** Writes are not the only path out. An egress read is another path.

## Consequences

- **More cards for a short time.** Until the build pins the read tools of each built-in server, unpinned reads on those servers ask under `gated`. Approval fatigue was the reason for ADR-0130, so each pin set lands with the change that removes the default.
- **More proposals from background runs.** A workflow that reads mail and then fetches a link makes a proposal, not a fetch.
- **The Pro tier and skill loading build on this.** A run that loads a skill from an outside registry is a run with untrusted instructions. Decisions 2 to 5 bound what that run can do without the owner. Decision 1 bounds what it can save.

## Order of work

1. Decision 3 (`activate_workflow` on the `confirm` arm, and the MCP case). It is small, and it closes a lasting-autonomy path.
2. Decision 5, one built-in server at a time: the pins first, then the removal of the default for that server.
3. Decision 4 (the counter on the run).
4. Decision 1 (pending skill revisions and the accept step on the skills page).
5. Decision 2 (effect groups, the revision capability list, the migration proposals, and the proposal after third-party content). It is the largest. It shares the effect group with decision 3.

Each slice states its worst error and its eval or gate before it builds (principle 1, [ADR-0133](./ADR-0133-evals-carry-the-product-direction-langfuse.md)).

## Not settled

- **The value of the fetch cap.** It waits on fetch counts from real research runs.
- **The theory page for skills.** Decision 1 is the first rule of it. The rest (which skills load in a run, the built-in set, the outside registries) waits on the theory work for the Pro tier.

## Amendment 2026-12-05: the owner approves a workflow's high-risk tools on its activation card

Owner decision, 2026-12-05 ([harness.md](../theory/harness.md) decision 23). A background run must reach every integration at run time. But a read that no authority confirmed asks under `gated`, and a background run has nobody to approve the card. So decision 2 grows:

- **The revision lists the high-risk tools that it uses, with the descriptor hash of each.** A tool is high risk when no existing authority confirms it for a background run: an MCP read with no code pin, no read-only resource, and no owner review; a `secret` read; an egress read (decision 5); or an outward `system` capability.
- **The activation card shows these tools and asks for one approval.** Code marks the tools, and the model writes one line for each: what it does and why the workflow uses it. Code supplies the risk as a fact.
- **The approval is a declaration on an approved revision,** which is one of the three authorities of this ADR. It applies only to runs of that revision. A changed descriptor ends it for that tool.
- **A run does not call a high-risk tool that its revision did not approve.** It continues without the tool and makes a proposal (ADR-0132) to add it.
- **Writes do not change.** After third-party content, a write is still a proposal.

The rejection of trust in `readOnlyHint` alone (ADR-0130, 2026-11-13) stays. The owner's approval on the card is the authority, not the hint.

## Alternatives rejected

- **#1888 option 2 (only user-authored evidence)** and **option 3 (a code check on new addresses):** they leave a stranger's directive possible with no owner review.
- **#1893 option 3 (plan, then execute):** it changes how every workflow run is written. Decisions 2 and 5 give most of its bound at a lower cost.
- **#1892 option 3 (Full Autonomy waives the activation card):** it lets a choice for one thread create lasting autonomy.
- **#1885 options 2 and 3 (rules by source or host):** they break the common "open the link in this mail" flow.
- **"Keep the current behavior" on each issue:** the Pro tier and skill loading make each residual larger.
