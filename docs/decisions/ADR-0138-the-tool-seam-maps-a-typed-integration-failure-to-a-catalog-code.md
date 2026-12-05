---
status: accepted
---
# ADR-0138 — The tool seam maps a typed integration failure to a catalog code

**Status.** Accepted; built. Owner decision, 2026-12-05. This is PR 2 of [the typed-failures plan](../plans/typed-failures-v1.md), with a smaller scope than the plan text, because [#1748](https://github.com/99Yash/alfred/pull/1748) moved the Google Workspace reads to the Google MCP servers.

Extends: [ADR-0072](./ADR-0072-chat-failure-taxonomy-is-structured-not-sniffed.md) (structure first, never sniff) from the chat seam to the tool seam. Keeps: [ADR-0070](./ADR-0070-persistence-poison-resistance-a-non-progressing.md) (no exception text crosses a boundary).

## Why

- **The model read "try again" for a failure that a retry cannot repair.** The floor admits a tool when the credential row is `active`. Then Google can refuse the refresh token inside the tool. The row becomes `needs_reauth`, and `GoogleReauthRequiredError` reaches the dispatcher. `toPublicAppError` mapped it to `tool_execution_failed`: "The tool failed unexpectedly. Please try again."
- **The chat showed no repair on that turn.** `connectNudgeFromDispatch` read only the floor's refusal code. The Reconnect offer came on the next turn, after the user retried.
- **The scope of the problem is small now.** After #1748, the native Google tools are `contacts.search`, `contacts.list`, `contacts.get`, and `sheets.append_values`. The Google MCP path already maps a refused grant to `mcp_reauth_required`.

## Decisions

1. **The tool seam owns the map.** `classifyToolFailure` in `packages/assistant/src/tool-runtime/internal/tool-failure.ts` maps a typed integration failure to a catalog code. An integration throws its own tagged class and never imports the catalog. Each other throw goes to `toPublicAppError` as before.
2. **The map is a closed union with an exhaustive switch.** One constructor list, `KNOWN_TOOL_FAILURES` (`GoogleCredentialSelectionError`, `GoogleReauthRequiredError`), gives both the runtime check and the union. The switch on `_tag` ends in `assertNever`, so a new class in the list does not compile until it has a code, and no arm can be dead. `GoogleReauthRequiredError` gets a `_tag` for this.
3. **Three catalog entries, each with an `integration` param:** `connection_required` (fix `connect`), `reauth_required` (fix `reconnect`), and `scope_required` (fix `reconnect`). The param is the integration of the tool that failed, because the user reconnects what the tool reads. The message states the fact only. The `fix` carries the repair.
4. **A direct call that fails with a `connect` or `reconnect` fix carries the connect nudge.** `connectNudgeFromDispatch` reads the `fix` of a `failed` result as well as the floor's refusal code. So on a direct call, the Reconnect offer comes on the turn where the failure happened. A read inside `system.code_run` does not get this yet (see "Open").
5. **The credential boundary keeps each state.** The token read returns `token`, `absent`, `needs_reauth`, or `missing_scope`, and the client throws `GoogleCredentialSelectionError` with `connection_required`, `reauth_required`, or `scope_required`. Account selection gives `reauth_required` when each candidate row is `needs_reauth`. A refresh that finds the row already `needs_reauth` (another worker was refused first) throws `GoogleReauthRequiredError`. So a row that changes between selection and the token read keeps its own repair.
6. **`contacts.search` keeps the cause when each source fails.** If a source failed with a class in `KNOWN_TOOL_FAILURES`, the tool rethrows the first such throw in source order, and the dispatcher maps it to its code. Otherwise the result is `integration_unavailable`.
7. **A reload keeps the card of a call that ran.** The stored tool call and `syncedChatToolCallSchema` carry `nonExecution`. The web hides the card only for a refusal before the call ran (`nonExecution: true`) that carries a nudge. A call that ran and failed shows its card and its offer, as it did live.
8. **A live offer refetches connection status.** The web hides an offer for an integration that reads as connected. A `chat.tool` frame with a nudge invalidates the status query, so a cached "connected" from before the failure does not hide the offer.
9. **One test proves the seam, and only the seam.** The owner agreed to this test (`packages/assistant/test/tool-runtime/dispatch/tool-failure.test.ts`). It proves this sequence: a fast-path tool throws a real `GoogleReauthRequiredError`, `dispatchToolCall` returns `reauth_required` with a `reconnect` fix, and `completedToolCall` derives the Reconnect nudge. It does not prove the production `contacts.*` route, the staged catch site, the persisted chat row, or the web offer. The acceptance check for this ADR is a direct `contacts.get` call in chat with a revoked Google refresh token: the same turn shows the failed card and the Reconnect offer, and a reload shows both.

## Alternatives

- **(a) The floor checks scopes and produces `missing_scope`.** Not chosen. The floor already refuses a contacts tool when no Google row holds the scope (`credentialSatisfies`). The live gap is a dead refresh token on a row that is still `active`, and only the tool call finds it.
- **(b) The full plan PR 2: a `_tag` on five classes, 401, 403, and 429 maps, and a lint hint for a plain throw in a tool body.** Not chosen. Most of those failures now cross the MCP path, which has its own codes. Add a member to the union when a native tool produces the failure.
- **(c) The classifier in `@alfred/contracts`, with a structural `_tag` check.** Not chosen. It would put integration knowledge in the contracts package. The assistant already imports these classes.

## Consequences

- **A failed direct call with a reconnect fix now shows an offer.** This includes `integration_unavailable` from contacts, and `mcp_reauth_required`. `account_read_failed` gets no offer: it occurs only in the `failures` list of a `contacts.search` result that succeeded. The web shows no offer for an integration that is connected, or for a slug with no connect flow (`mcp`). The card of the failed call stays.
- **Two codes name a missing scope, at two points.** The floor's `missing_scope` (a `ToolUnavailabilityCode`) is still never produced: a Google row that fails the connected rule reads as `needs_reauth` at the floor. The execution code `scope_required` comes from the Google client when the tool runs, for the contacts tools and `sheets.append_values`.

## Open

These need an owner decision on the repair contract before code changes:

- **The repair target.** A nudge carries an integration slug and an action. A different account or permission can make the same slug read as connected, and `mcp` names no connection to repair. A precise target (a grant, a permission, or a connection) and proof that the same target is usable again are not designed.
- **Code Mode.** Code Mode is the default (ADR-0124), and the three contacts tools are eligible. `hostReadOutcome` turns a nested `reauth_required` into a `failed` refusal with a message, and `system.code_run` carries no repair. If the script catches the failure, the outer result can complete with only a count of failed reads.
- **The source permission of Contacts.** The floor and the token read accept either Contacts scope for both sources. A user who granted only Saved Contacts passes them for an Other Contacts call, and Google refuses it with an error that is not in the union. The status page still reads Contacts as connected.
- **A stored refusal from before this change shows as before** if its row has `nonExecution: true`. The turn log wrote that field on each refusal, so old rows have it.
