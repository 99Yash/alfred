---
status: accepted
---
# ADR-0138 — The tool seam maps a typed integration failure to a catalog code

**Status.** Accepted; built. Owner decision, 2026-12-05. This is PR 2 of [the typed-failures plan](../plans/typed-failures-v1.md), with a smaller scope than the plan text, because [#1748](https://github.com/99Yash/alfred/pull/1748) moved the Google Workspace reads to the Google MCP servers.

Extends: [ADR-0072](./ADR-0072-chat-failure-taxonomy-is-structured-not-sniffed.md) (structure first, never sniff) from the chat seam to the tool seam. Keeps: [ADR-0070](./ADR-0070-persistence-poison-resistance-a-non-progressing.md) (no exception text crosses a boundary).

## Why

- **The model read "try again" for a failure that a retry cannot repair.** The floor admits a tool when the credential row is `active`. Then Google can refuse the refresh token inside the tool. The row becomes `needs_reauth`, and `GoogleReauthRequiredError` reaches the dispatcher. `toPublicAppError` mapped it to `tool_execution_failed`: "The tool failed unexpectedly. Please try again."
- **The chat showed no repair on that turn.** `connectNudgeFromDispatch` read only the floor's refusal code. The Reconnect offer came on the next turn, after the user retried.
- **The scope of the problem is small now.** After #1748, the only native Google tools are `contacts.search`, `contacts.list`, and `contacts.get`. The Google MCP path already maps a refused grant to `mcp_reauth_required`.

## Decisions

1. **The tool seam owns the map.** `classifyToolFailure` in `packages/assistant/src/tool-runtime/internal/tool-failure.ts` maps a typed integration failure to a catalog code. An integration throws its own tagged class and never imports the catalog. Each other throw goes to `toPublicAppError` as before.
2. **The map is a closed union with an exhaustive switch.** `KnownToolFailure` is `GoogleCredentialSelectionError | GoogleReauthRequiredError`. The switch on `_tag` ends in `assertNever`, so a new member does not compile until it has a code. `GoogleReauthRequiredError` gets a `_tag` for this.
3. **Three catalog entries, each with an `integration` param:** `connection_required` (fix `connect`), `reauth_required` (fix `reconnect`), and `scope_required` (fix `reconnect`). The param is the integration of the tool that failed, because the user reconnects what the tool reads.
4. **A failed call whose `fix` is `connect` or `reconnect` carries the connect nudge.** `connectNudgeFromDispatch` reads the `fix` of a `failed` result as well as the floor's refusal code. So the Reconnect offer comes on the turn where the failure happened.
5. **A reload keeps the card of a call that ran.** The stored tool call and `syncedChatToolCallSchema` carry `nonExecution`. The web hides the card only for a refusal before the call ran (`nonExecution: true`) that carries a nudge. A call that ran and failed shows its card and its offer, as it did live.
6. **One test proves the seam.** A real `GoogleReauthRequiredError` goes through `dispatchToolCall` and gives `reauth_required` and a Reconnect nudge (`packages/assistant/test/tool-runtime/dispatch/tool-failure.test.ts`). The owner agreed to this test.

## Alternatives

- **(a) The floor checks scopes and produces `missing_scope`.** Not chosen. The floor already refuses a contacts tool when no Google row holds the scope (`credentialSatisfies`). The live gap is a dead refresh token on a row that is still `active`, and only the tool call finds it.
- **(b) The full plan PR 2: a `_tag` on five classes, 401, 403, and 429 maps, and a lint hint for a plain throw in a tool body.** Not chosen. Most of those failures now cross the MCP path, which has its own codes. Add a member to the union when a native tool produces the failure.
- **(c) The classifier in `@alfred/contracts`, with a structural `_tag` check.** Not chosen. It would put integration knowledge in the contracts package. The assistant already imports these classes.

## Consequences

- **A failure with a reconnect fix now shows an offer.** This includes `integration_unavailable` and `account_read_failed` from contacts, and `mcp_reauth_required`. The web shows no offer for an integration that is connected again, or for a slug with no connect flow (`mcp`). The card of the failed call stays.
- **`contacts.search` keeps `integration_unavailable` when both sources fail.** Each source failure in its `failures` list now has the classified code, for example `reauth_required`.
- **A stored refusal from before this change shows as before** if its row has `nonExecution: true`. The turn log wrote that field on each refusal, so old rows have it.
