---
status: accepted
---
# ADR-0096 — A read-only MCP surface downgrades the `mcp.call` approval floor STRUCTURALLY, with no per-descriptor review

**Decision.** `mcp.call`'s `high` approval floor drops to `low` for a tool that satisfies two independent, durably-recorded conditions: the tool reached Alfred from a built-in read-only protected resource (`builtInReadOnlyResourceTool`, ADR-0094; ADR-0130 amendment (h) adds a tool that its revision routes to a built-in read endpoint), AND the published catalog recorded that tool's own `annotations.readOnlyHint` as true (`mcp_catalog_revisions.read_only_hints`). No `mcp_tool_policy` row is required.

Four sub-decisions follow:

1. **A reviewed policy row wins outright, in both directions.** It is the user's explicit decision about one exact descriptor, so it must be able to RAISE the tier as well as lower it. A row whose persisted tier is out of enum takes the floor and does NOT fall through to the structural branch.
2. **A tool the user has EVER reviewed never takes the structural branch.** If a reviewed descriptor has drifted, the exact-hash lookup misses, and the answer is the floor — not a fresh structural downgrade. The structural branch would re-prove that the NEW descriptor is a read, which is true and is not the question: a review that RAISED the tier would otherwise be cancelled by a server-side description edit, silently. `resolveMcpToolIdentity` answers this with one hash-blind `exists` over `mcp_tool_policy`, in the same query.
3. **The per-tool claim is PROJECTED at publication, not scanned at the gate.** `projectCatalogRevision` writes `{ [remoteName]: boolean }` beside `descriptor_hashes`, so the gate resolves one tool by name.
4. **The risk gate re-reads the claim from persisted state.** It does not infer "this catalog is all reads" from the fact that the ADR-0095 admission gate exists.

**Extends ADR-0088** (the floor stays a floor; this adds a second authority for lowering it). **Depends on ADR-0094** for the read-only resource pin and the annotation condition. **Does not change ADR-0069**: the autonomy toggle still cannot lower anything.

---

## The problem this fixes is a cost asymmetry, not a missing feature

Two doors answer a GitHub question. `github.search` and its siblings are curated reads carrying `riskTier: "no_risk"`, so they cost the user nothing. `mcp.call` carries `high`, so every call stages an approval.

Both doors read the same private repositories under the same `repo` grant. So Alfred already grants approval-free private-repository reads; the MCP door charges an approval for the identical read because it was built second and behind a conservative floor. That is not a security posture, and the fix is not to make the cheap door expensive.

The consequence today is that a read-only MCP call cannot compete with a curated read, which makes the whole MCP catalog decorative. This ADR is what makes the catalog usable at all.

## Why the reviewed path was not the answer on its own

`mcp_tool_policy`, `upsertToolPolicy`, and the whole ADR-0088 fail-closed resolver are BUILT. `upsertToolPolicy` has **no production caller** — only tests. So the reviewed downgrade is complete and unreachable: there is no surface on which a user can record a review.

Wiring that surface was the obvious alternative and it is rejected as the SOLE mechanism for the same reason ADR-0094 rejected its alternative (b): it asks the user to be the read/write classifier, one descriptor at a time, on schemas they did not author and cannot fully evaluate. Alfred can answer the question structurally with two facts it already pins itself. Asking a human to re-answer it 28 times is not more safety, it is a worse oracle plus a cost.

## Why the structural authority is trustworthy

Neither condition is a claim Alfred takes from the model or from the call.

- `readOnlyResource` is pinned in Alfred's own built-in registry. A server cannot set it.
- `readOnly` was projected from the descriptor the catalog actually published, at publication, from a typed `Tool`.

**Publication DERIVES the projection; it does not accept one.** `PublishCatalogRevisionInput` takes `descriptors: readonly Tool[]` and nothing else about the catalog. `projectCatalogRevision` builds the hash map and the read-only map in one loop over that array, so no caller can hand the database a read-only map that claims `true` for a tool its own descriptors call a write. That is stronger than the name-coverage check this ADR originally shipped with: a coverage check proves the map covers the right NAMES and says nothing about the values, so `Object.fromEntries(tools.map((t) => [t.name, true]))` would have passed it and granted a downgrade to every tool in the catalog.

A server CAN lie by asserting `readOnlyHint: true` on a write tool. That defeats this condition and does not defeat the resource pin, which serves no write tool. The two controls fail in different directions, which is the same argument ADR-0094's amendment makes for admission, applied one layer up.

The layering is the point of sub-decision 4. Admission runs in `McpRawClient`; the risk gate runs in the dispatcher against the database. If the gate inferred "read-only endpoint implies every tool is a read", then a revision published before ADR-0095 — or by any path that skipped the client — would inherit a downgrade nothing checked. Reading the projected claim costs one JSON key lookup and removes that inheritance.

## What is deliberately NOT downgraded

- **A user-added server.** `readOnlyCatalog` is false for every endpoint no built-in claims, so it keeps the `high` floor. It has no downgrade path at all until the reviewed surface is wired, which is stated as residual risk below.
- **A tool with no annotation.** An absent optional annotation carries no claim. `projectCatalogRevision` records `false`, and the gate needs a `true`.
- **A tool with a reviewed row under a drifted descriptor.** Sub-decision 2. This costs a downgrade the structural branch could otherwise grant, and it is the only reading faithful to a review that raised the tier.
- **Any revision published before this change.** Migration `0113` defaults `read_only_hints` to `{}`. There is no backfill, on purpose: a pre-ADR-0095 revision was never checked against the read-only surface, so backfilling would grant a downgrade the admission gate never authorized. Republication with the SAME revision hash does not repair it either, because publication is `onConflictDoNothing`.

## Why `low` and not `no_risk`

> **Correction (2026-11-19, ADR-0130 decision 1).** The next sentence was false. Under `gated`, every call below `high` asked, so a `low` read was not approval-free. Now, under `gated`, a confirmed `ordinary` read runs with no card, and a `secret` read or a read with no class asks.

Only `high` gates, so `low` is already approval-free and costs the user exactly what a curated read costs. It stops short of `no_risk`, which the curated reads carry, because the two are not the same claim: a curated read is an Alfred-authored call with a fixed shape, while an MCP read runs a server-authored schema against model-chosen arguments. The distinction changes nothing about the gate; it keeps the tier honest about what it is describing.

## Alternatives

- **(a) Wire a manual per-descriptor review surface and keep the floor otherwise.** Rejected as the sole mechanism, per the argument above. It stays desirable for user-added servers.
- **(b) Downgrade every tool on a read-only-pinned connection, without reading the per-tool claim.** Rejected. It is one condition dressed as two, and it makes the gate inherit an assumption about the admission path having run. The extra cost of not doing this is one JSON key lookup.
- **(c) Downgrade to `no_risk`.** Rejected as dishonest about the argument shape; see above. It would also make an MCP read indistinguishable from a curated read in every audit view.
- **(d) Leave the floor alone and accept a decorative catalog.** Rejected as an accidental decision. If the MCP-only GitHub direction is to end, it should end explicitly, not because the approval cost made it unusable.
- **(e) Let a corrupt policy row fall through to the structural branch.** Rejected. A present-but-unreadable review is an uncertainty, and ADR-0088's rule is that every uncertainty takes the floor. Falling through would let a corrupt row read as "no review", which is strictly weaker than what the row was trying to say.
- **(f) Let a DRIFTED reviewed row fall through to the structural branch.** Rejected, per sub-decision 2, and for the reason of (e) one step further out. The alternative considered was to bind the structural branch to the same descriptor hash the review binds to. That is a larger change for the same outcome, because the hash is already what produces the miss.
- **(g) Accept a supplied read-only map at publication and check its name coverage.** Rejected — this is what the first version of this decision shipped. See "Publication DERIVES the projection" above. The check was real, and it guarded the wrong axis.

## Residual risk

- **`upsertToolPolicy` still has no production caller.** A user-added server therefore has no downgrade path whatsoever. This ADR does not fix that; it makes the built-in case not depend on it.
- **The structural downgrade is not audited per call.** ADR-0088's residual (1) already names the missing breadcrumb: the staging row persists the EFFECTIVE tier, not the authority that produced it. A structural downgrade is now a second unnamed authority in that same gap. The bound call's `riskTierDowngradeReason` log (`BoundToolCall.effectiveRiskTier`, since the ADR-0088 amendment of 2026-10-26) records that a downgrade was allowed, not which of the two branches allowed it.
- **A read is not nothing.** A downgraded read still pulls private repository content into the model's context. The argument here is a comparison to the curated reads, which do the same thing for free — not a claim that reads are harmless. If that posture changes, it must change for BOTH doors, and this ADR is then the wrong half to revisit first.
- **`read_only_hints` is projected for EVERY server, not only for a read-only built-in.** It is derived from the descriptors, so a user-added server's revision also records what its tools claimed. Nothing reads it there today, because a downgrade needs `readOnlyResource` as well. But if a later registry edit ever claimed an endpoint a user had already added, that connection's existing revisions would become downgrade-eligible on a claim the ADR-0095 `write_tool` gate never saw — the same inheritance this ADR refuses for pre-0113 rows. No door creates that state today: `ensureBuiltInConnection` mints the built-in row, and a user-added row keeps the endpoint the user gave it.
- **A structurally downgraded tool still pays the RECOVERY cost of an effectful call.** The downgrade removes the approval prompt and nothing else. With no `mcp_tool_policy` row, the tool's `effectClass` is `unknown`, so the broker takes the effectful ledger path: an ambiguous failure on a READ becomes a blocked barrier that needs a recovery decision. A curated `github.*` read never does that. Closing this gap means giving the structural branch an effect-class opinion too, which is a separate decision.
- **No test proves the branch table**, per repository policy. The compiler cannot reach a runtime tier decision, so the proof is `references/scratch/probe-structural-risk-downgrade.ts`, which drives `resolveMcpCallRiskTier` against a real database over ten rows and reads them all as designed: read-only endpoint with a published hint is the ONLY row that reaches `low`; a missing hint, an ordinary endpoint, a corrupt reviewed tier, a drifted review in either direction, and a stale catalog revision each hold `high`; and a reviewed row on the exact descriptor moves the tier in both directions. The probe publishes real `Tool` descriptors and lets `projectCatalogRevision` derive the hint, so the `true` branch runs through the same projection production uses. Being a scratch probe, nothing re-runs it — a later edit to `effectiveMcpRiskTier` has no gate behind it.
- **`test/mcp/risk.test.ts` was in the `tsconfig.test.json` exclude baseline** when this landed, so its `publishCatalogRevision` fixture was repaired against a red test run rather than a compile error. Three MCP suites sit in that baseline (`risk`, `manager-lifecycle`, `streamable-http`); until they leave it, a compile-time proof about this path is weaker than it looks.

## Amendment, 2026-11-13 — code-owned policy entries for built-in reads ([ADR-0126](./ADR-0126-the-model-uses-google-workspace-through-the-google-mcp-servers.md))

**What changed.** The Google Workspace servers are read-write resources, so the structural branch does not apply to them. The owner decided that their reads drop from `high` to `low` through code-owned policy entries. Each entry binds one remote tool of one built-in to one descriptor hash (`packages/assistant/src/connections/mcp/built-in-tool-pins.ts`). `builtInToolPolicy` returns the entry only for an exact hash match. The owner rejected two weaker rules: `readOnlyHint` alone, and a name pin plus the hint.

**Where the entries live.** In code, not in `mcp_tool_policy` rows. An entry has the fields of a row that a review sets (`riskTier: "low"`, `effectClass: "read"`, `retryContract: "never"`). A database row needs a connection id, so it would need a write for each connection and a second write each time a pin changes. A code entry changes with the deploy that changes the pin.

**Precedence.** `resolveMcpToolIdentity` sets `codePolicy` only when the owner never reviewed the tool under any hash. So sub-decisions 1 and 2 hold: a review wins in both directions, and a drifted review keeps the floor. `effectiveMcpRiskTier` reads, in order: the review, the drifted review (floor), the code entry, the structural branch, the floor. A code entry lowers the tier only when the published descriptor also asserts `readOnlyHint`, the rule a review already follows (ADR-0069 amendment). So neither the pin nor the hint is enough alone.

**Fail closed.** A server that changes a descriptor gets a new hash. The pin misses, and the tool goes back to `high` and to the `unknown` effect class. `pnpm --filter @alfred/assistant mcp:policy-drift` lists each pinned read that drifted, each pin with no live read, and each live read with no pin. It exits 1 when it finds one. `--write` rewrites the pins from the live tools that assert `readOnlyHint`; the owner reviews the diff before the commit, because each pin approves one descriptor as a read.

**The effect class.** This closes the residual risk "a structurally downgraded tool still pays the recovery cost of an effectful call" for the pinned reads. `mcpToolEffectClass` returns the review's class, else the code entry's class, else `unknown`. The broker, the recovery successor check, and the settlement check read it. A pinned read takes the read path: no ambiguity barrier, so a failed read does not block the run. A completed pinned read gets its audit row with `policy_revision` null, so the provenance guard (ADR-0125, decision 7) sees it. The structural branch keeps its residual risk: a GitHub read still takes the effectful path.

**Residual risk.** No test proves the branch order. The proof is the compiler and the local probe that ADR-0126 names. The pins hold Developer Preview descriptors, so drift is likely, and each drift costs an approval card until the pins change. Nothing runs the drift script on a schedule.

## Amendment, 2026-11-18 — the structural branch has the `read` effect class

**Why.** The residual risk above says: "The structural branch keeps its residual risk: a GitHub read still takes the effectful path." The paired evaluation of ADR-0124 (PR #1784) hit it. A GitHub MCP read has no review and no code pin, so `mcpToolEffectClass` returns `unknown`. The broker then sends the read through the write ledger. A tool error on the read becomes "the remote MCP write may have completed", and the retry is blocked. But the read route of ADR-0124 (`mcpReadFacts`) already counts the same call as a confirmed read.

**The decision (2026-11-18).** `mcpToolEffectClass` uses the read authority of `mcpReadFacts`. The order is: the owner's review, then the code-owned entry, then the structural branch (a built-in read-only endpoint and the tool's published `readOnlyHint`), then `unknown`. A review that drifted still gives `unknown`, as it gives the `high` floor for the tier.

**Why this is safe.** The structural branch already removes the approval card. A retry of a failed read is a smaller grant than a read with no card. One rule now decides "is this a read" for the route, the tier, and the recovery path, so the three cannot disagree.

## Amendment 2026-11-19 — a `low` read is not approval-free by itself ([ADR-0130](./ADR-0130-chat-reads-ask-only-for-secrets-with-one-size-rule-and-discovery-in-the-sandbox.md) decision 1)

- The section "Why `low` and not `no_risk`" said that `low` was approval-free. That was false under `gated`. The text now carries a correction.
- Under `gated`, a structural or pinned read runs with no card only when its class is `ordinary`. A pin marks one exact descriptor `ordinary`. A read with no pin gets its integration's default class. GitHub's default is `secret`, so a drifted GitHub pin asks. (Superseded by the amendment of 2026-12-01: no integration has a default, and a read with no pin has no class.)
- GitHub reads now have pins in `built-in-tool-pins.ts`. `run_secret_scanning` has no pin and is in `BUILT_IN_SECRET_READS`, so it always asks under `gated`.

## Amendment 2026-12-01 — an unpinned built-in read has no class ([ADR-0136](./ADR-0136-an-effect-past-the-turn-needs-the-owners-authority.md) decision 5, #1886)

A built-in read gets its class from a code pin, not from the integration default. An unpinned descriptor has no class and asks under `gated`. The build adds pins for the read tools of each built-in server that has none, and does not pin a tool that fetches a URL from its arguments (Linear `extract_images`, `get_attachment`).

Built (#1886): `builtInReadClass` returns no class for an unpinned descriptor, and the registry has no `readClassDefault`. A drifted GitHub pin now asks as an unclassified read, not as a `secret` read. `BUILT_IN_EGRESS_READS` lists the URL-fetch reads, which have no class even with a pin. The Linear pins wait for a stored Linear catalog.

`builtInPinnable` is the one rule for which tools code may pin. The gate and the drift tool both call it. A Linear pin binds only a tool that its revision routes to `/mcp/readonly`. Thus, if the read side drops and `/mcp` gives the same descriptor, the pin grants nothing, and the read asks (ADR-0130 decision 9). The scope: the change applies only where code owns the class. A read that code does not confirm, for example a Linear tool on `/mcp`, still takes its class from an exact owner review (ADR-0130 amendment (a)).
