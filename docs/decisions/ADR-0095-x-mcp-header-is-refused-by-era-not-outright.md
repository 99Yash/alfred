---
status: accepted
---
# ADR-0095 — Alfred refuses `x-mcp-header` in the era that ACTS on it, and pins the legacy protocol era for a built-in whose catalog declares it

**Amended 2026-12-12 (owner):** a tool whose own schema Alfred refuses is left out alone, and the other tools stay usable. See the amendment at the end.

**Decision.** `x-mcp-header` in a tool's input schema is refused when the NEGOTIATED protocol era mirrors it into a `Mcp-Param-*` request header, and admitted when the negotiated era ignores it. A built-in provider may pin the legacy era (`2025-11-25`) for exactly this reason. GitHub's built-in pins it.

Three sub-decisions follow:

1. **The condition is the negotiated era, never the pin.** `McpRawClient` reads the negotiated profile's own `mirrorsParamHeaders` field at admission, and reads it fail-closed (`!== false`), so an absent negotiation refuses rather than admits. A pin that fails, or that a later edit removes, therefore closes the gate again by itself, and the proof is the expression rather than the order in which `#connect` assigns its fields.
2. **A pinned era is a choice between two supported profiles, not a fallback.** `MCP_PROTOCOL_PROFILES` in `protocol.ts` implements both eras in full. The pin is one field on the built-in definition (`pinLegacyProtocol`), spread into the client by `liveClientFactory` together with the ADR-0094 read-only flag.
3. **"Which era mirrors" is a field on the profile, not a comparison at the call site.** `MCP_PROTOCOL_PROFILES[era].mirrorsParamHeaders` is the one home for the fact, so a third era must declare it and the admission rule never restates an era literal. `McpNegotiatedServer` already spreads the whole profile, so the client reads the field it was given.

**Amends the first-profile rule** in `docs/plans/archive/mcp-2026-07-28-client-migration.md`, which said to reject the keyword outright. **Does not change ADR-0094** (the read-only resource pin and the annotation condition both still apply). **Does not change ADR-0088** (`mcp.call` still stages an approval for every tool).

---

## Why this is a decision and not a bug fix

The unconditional refusal was deliberate. `docs/research/mcp-2026-07-28-client-opportunities.md` states the reasoning: "Do not let a server-authored schema silently create a new model-selected header channel", and "make an explicit policy choice before enabling modern calls". PR #607 implemented the safe first profile.

Two things about that profile were not known when it shipped.

**The refusal is load-bearing today, not a placeholder.** Alfred negotiates `versionNegotiation: { mode: "auto" }`, and GitHub supports `2026-07-28`, so Alfred was already making modern calls. The keyword gate was the only thing between a server's schema and the header channel.

**It also refuses GitHub's entire read-only catalog.** 21 of the 28 tools at `/mcp/readonly` declare `x-mcp-header` on `owner` and `repo`. So the whole catalog fails admission with `invalid_schema` on `get_commit`, whatever the OAuth consent screen granted. This was invisible until PR #958 widened the scope ask: the previous 8-tool catalog published only because none of those 8 tools used the keyword. Widening the scopes is what exposed the second gate behind the first.

So "leave the rule alone" is not a neutral option. It means the GitHub MCP catalog can never publish.

## What the era actually controls

The SDK gates the whole behavior on one condition:

```
const mirroringActive = this.getProtocolEra() === "modern" && detectProbeEnvironment() !== "browser";
```

In the legacy era the SDK builds no `Mcp-Param-*` header and the declaration is inert JSON on a schema keyword Alfred never reads. The channel the research note warns about does not exist there. Refusing the keyword in that era protects nothing and costs the catalog.

## Measured, 2026-09-03, against `https://api.githubcopilot.com/mcp/readonly`

| Configuration | Result |
| --- | --- |
| Modern era, raw descriptor | `list_branches` succeeds; the request carries `Mcp-Param-Owner` and `Mcp-Param-Repo` |
| Modern era, `x-mcp-header` stripped from the descriptor | `ProtocolError: header mismatch: missing Mcp-Param-repo header for parameter "repo"` |
| Legacy era, raw descriptor | 28 tools listed, NO `Mcp-Param-*` header sent, `list_branches` succeeds with `owner` and `repo` in the request body |

The live 28 descriptors were then driven through Alfred's own admission path:

| Era | Read-only pin | Resource | Result |
| --- | --- | --- | --- |
| legacy | on | `/mcp/readonly` | publishes 28 |
| modern | on | `/mcp/readonly` | refused, `invalid_schema` on `get_commit` |
| legacy | on | `/mcp` | refused, `write_tool` on `add_comment_to_pending_review` |
| legacy | off | `/mcp` | publishes 47 |

Row 1 is Alfred's configuration. Rows 2 to 4 are what keeps rows 1's admission from being vacuous.

## Alternatives

- **(a) Strip `x-mcp-header` from the descriptor at admission.** Rejected because it does not work. GitHub enforces the header in the modern era, so the call fails with a header mismatch. It would also make the stored descriptor differ from the wire truth, which is what `mcp_catalog_revisions.descriptors` exists to preserve.
- **(b) Admit the keyword in the modern era and accept the mirroring.** Deferred, not rejected. It needs a bound on header name and value size, and an argument that `Mcp-Param-*` cannot reach a credential, authorization, cache, proxy, or SSRF decision. The evidence is not bad — the SDK validates each declaration as an RFC 9110 token on a statically reachable primitive property, the `Mcp-Param-` prefix cannot collide with `Authorization`, Alfred's own `fetch` wrapper sets its headers last, the endpoint authorizer pins the URL, and the mirrored value is already in the request body. What is missing is a size bound on a model-chosen value. That is a separate decision with its own residual risk.
- **(c) Keep the unconditional refusal and give up on the catalog.** Rejected. It makes the reconnect pointless and ends the "MCP-only GitHub" direction by accident rather than on purpose.
- **(d) Pin the legacy era globally instead of per built-in.** Rejected. A user-added server has no `x-mcp-header` problem until it declares one, and the era condition already handles that case: such a server's descriptor is refused in the modern era, which is the correct answer for a server Alfred has not reviewed.

## What the legacy era costs

The modern era's per-connection features are what Alfred gives up on this one connection: the modern list-change subscription (Alfred sets `autoRefresh: false` and drives refresh itself, so this is a notification path, not a correctness one), the `_meta` protocol-version envelope, and modern cache-scope handling. Session termination moves back to the legacy `Mcp-Session-Id` path, which `SdkMcpProtocolClient.close` already implements. OAuth is unaffected: GitHub uses a static client id from the environment, not dynamic registration.

## What happens if GitHub drops the legacy era

`versionNegotiation: { mode: "legacy" }` asks for `2025-11-25` and nothing else. It is not a floor with a fallback. So if GitHub stops offering that version, the SDK finishes `connect` with no negotiated era, and `SdkMcpProtocolClient.connect` refuses:

```
McpClientError(unsupported_protocol_version):
  The MCP server did not negotiate the pinned legacy protocol 2025-11-25
```

The connection then goes to `failed` with that text in `lastError`, and the boss sees no GitHub MCP catalog at all. This is loud and it is the correct direction — the alternative is negotiating the modern era, in which 21 of GitHub's read-only descriptors declare a keyword Alfred refuses, so the refresh would fail one layer later with a message about `get_commit` instead. The named error is what keeps an operator from reading the outage as a transport bug.

There is no automatic recovery. Removing the pin is a code edit, and it is only safe once alternative (b) below is decided, because the modern era is exactly what the pin exists to avoid.

## Residual risk

- **The pin is per provider, so a second built-in that declares the keyword needs the same decision made again.** That is intentional. The field is on the definition so the answer is visible beside the endpoint it applies to.
- **Nothing gates the pin itself.** If GitHub stops declaring `x-mcp-header`, the pin becomes unnecessary and nothing will say so. The cost of leaving it is the feature list above.
- **The pin has no self-healing path.** The failure above needs a human, and nothing watches for it other than the connection row's status.
- **Alternative (b) stays open.** Until it is decided, Alfred cannot use a modern-era server that declares the keyword, and pinning the legacy era is the only way to read one.
- **This change adds no test**, per repository policy. The era condition is proved by the existing `rejects unsafe names and schemas before compiling the catalog` case, now negotiating the modern era, and by the live-catalog matrix above, captured in `references/scratch/probe-live-github-catalog-admission.ts`.

## Amendment — 2026-12-12: a tool with an unsafe schema is refused alone

Owner decision, 2026-12-12, after the Railway MCP incident.

### What happened

On 2026-12-12 at 01:55 UTC, the Railway MCP server listed 143 tools. Alfred stored 71 tools on 2026-11-11. One new tool, `fork-create`, declares the pattern `^(?!.*\.\.)[A-Za-z0-9._/-]+$`. RE2 cannot compile a negative lookahead, so the #1865 guard refused the tool. The client then refused the whole catalog. The manager wrote `failed` and cleared the catalog pointer, and the weekly sweep emailed the owner to reconnect. The OAuth grant was healthy. A reconnect lists the same catalog, so it cannot repair this.

The rule of this ADR and of #1865 is correct for one tool. Its scope was wrong. A server can add a tool at any time, and one new tool took away 142 tools that Alfred can check safely. The MCP specification of 2026-07-28 takes the same view for `x-mcp-header`: a client must leave out the invalid tool, so that one bad tool does not block the others.

### Decisions

1. **A fault in one tool's own descriptor refuses that tool only.** These faults are per tool: an unsafe schema (`x-mcp-header` in a mirroring era, `$id`, `$anchor`, a non-local `$ref`, the complexity limits, a `patternProperties` key that RE2 cannot compile), a descriptor over `MAX_TOOL_DESCRIPTOR_BYTES`, and a schema that the validator cannot compile. `refreshCatalog` leaves the tool out and keeps the other tools. Alfred never compiles a refused schema and never calls a refused tool. So the reasons for each check (header injection, Ajv cache poison, ReDoS) still hold.
2. **A fault of the catalog's contract still refuses the whole catalog.** These stay: a bad tool name, a repeated name, a write tool on a read-only catalog (ADR-0094), and the catalog caps (`assertCatalogContract`). A refused tool counts toward `maxCatalogTools`, so a server cannot list without bound. A refused descriptor does not count toward `MAX_CATALOG_BYTES`, so one large refused tool cannot take the other tools away.
3. **When every tool is refused, the catalog fails** with `invalid_schema`, as before.
4. **The revision records the refusals.** `McpCatalogSnapshot.refusedTools` and `mcp_catalog_revisions.refused_tools` hold each refused name and its reason. The revision hash covers the refused names only, and only when the list is not empty. So every existing revision keeps its hash, and a new library error text does not mint a new revision.
5. **The owner can see a refusal.** The manager logs `mcp_tools_refused`. A ready tile shows "N tools left out", also when the read endpoint dropped, and its detail names each tool and reason. A call to a refused name fails with `unknown_tool`. The tool runtime gives the model its fixed fallback text for that error, so the server-written reason never reaches the model.

6. **A refused tool that Alfred's own code calls refuses the whole catalog** (owner, 2026-12-12: "fail the row now"). A built-in definition declares the tools that Alfred's own code calls by name (`codeCalledTools`; the lists are in `connections/mcp/constants.ts`), and the readers type their tool names from the same lists, so the compiler refuses a call to an undeclared name. If admission refuses one of them, `refreshCatalog` fails with `invalid_schema` and names the tool and the reason. The row goes `failed` with the repair `none_by_user` (ADR-0100 amendment 2026-12-12), so the card, the tile, the briefing and the email show it. A tool that only the model calls is still refused alone.
7. **A `pattern` that RE2 cannot compile does not refuse its tool** (owner, 2026-12-12: "have the model look at the rule"). RE2 has no lookaround and no backreference. Every other engine that has them can backtrack, so no library both reads such a pattern and keeps the #1865 guarantee. zod `fromJSONSchema` and Effect `fromJsonSchemaDocument` run `pattern` on the native engine. The validator does not check such a pattern (`schemaPatternMatcher`), and it checks every other keyword. The model reads the pattern in the descriptor from `mcp.inspect_tool`, and the server checks its own input. A wrong value comes back as a server error, which the model can read and correct. This is principle 4: code keeps the guarantee (no backtracking regex runs in Alfred), and the model judges the value. A `patternProperties` key that RE2 cannot compile still refuses the tool. A key decides which properties exist, so the validator cannot skip it without a change to what the schema allows.

### What this changes in the body above

- Sub-decision 1 says that a pin that fails "closes the gate again by itself". The gate still closes, but now for each tool that declares the keyword. The row stays `ready` with those tools left out.
- The live-catalog table row "modern, refused, `invalid_schema` on `get_commit`" now reads: publishes 7 and leaves out 21.
- The failure section says the refresh "would fail one layer later with a message about `get_commit`". It now publishes the tools that pass, and the tile shows "21 tools left out".
- The residual risk "nothing watches for it other than the connection row's status" is now weaker: the row status does not change. Only the tile and the log show the loss.

### Across sources

The rule applies to every MCP server, built-in or added by the owner, and to the read endpoint of a built-in (ADR-0130 decision 9). It reads only what the server declares. It has no list of servers or tools.

### Residual risk

- A refused tool stays unusable until Alfred's client changes or the server changes its schema. Nothing tells the model that the tool exists.
- A refusal of a tool that only the model calls does not alert. Only the tile and the log show it.
- A regression of the GitHub pin leaves 21 tools out. It fails the row only when one of them is a tool that Alfred's own code calls.
- A read-endpoint refusal of a tool that the main endpoint serves is a loss of read authority: the main descriptor stays, but its reads ask for approval (ADR-0130 decision 9). `readEndpointFault` does not record it, so the tile does not show it.
- The log line repeats at each catalog activation while the refusal stays.
- Decision 7: Alfred sends a value that breaks an unchecked `pattern`, and only the server catches it. A server that does not check its own input gets the bad value. Alfred does not tell the model which patterns it did not check. The same applies to an unchecked `pattern` in an output schema: Alfred accepts a result that breaks it.
- Two new tests, at the owner's request, in `packages/assistant/test/mcp/client.test.ts`. They used the live `fork-create` pattern first. After decision 7 they use `$anchor`, which is still a per-tool fault. `refuses one tool whose schema is unsafe and keeps the other tools` proves decisions 1, 4 and 5. `fails the catalog when it refuses a tool that Alfred's own code calls` proves decision 6. The existing admission cases each list one bad tool, so they now prove decision 3.
- A third test, at the owner's request: `admits a tool whose pattern RE2 cannot compile, and checks the rest of its schema` uses the live `fork-create` pattern and proves decision 7.

### Not settled

- Whether an overnight observability workflow watches refusals and other silent losses, and reports them to the operator.
- Whether the model gets a list of the refused tools, so that it can tell the user why it cannot act.
