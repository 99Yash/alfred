---
status: accepted
---
# ADR-0138 — The tool seam maps a typed integration failure to a catalog code

**Status.** Accepted; built. Owner decision, 2026-12-05. Amended 2026-12-07 (owner): the repair contract of the "Open" section is decided, and the amendment is built (see "Amendment 2026-12-07"). This is PR 2 of [the typed-failures plan](../plans/typed-failures-v1.md), with a smaller scope than the plan text, because [#1748](https://github.com/99Yash/alfred/pull/1748) moved the Google Workspace reads to the Google MCP servers.

Extends: [ADR-0072](./ADR-0072-chat-failure-taxonomy-is-structured-not-sniffed.md) (structure first, never sniff) from the chat seam to the tool seam. Keeps: [ADR-0070](./ADR-0070-persistence-poison-resistance-a-non-progressing.md) (no exception text crosses a boundary).

## Why

- **The model read "try again" for a failure that a retry cannot repair.** The floor admits a tool when the credential row is `active`. Then Google can refuse the refresh token inside the tool. The row becomes `needs_reauth`, and `GoogleReauthRequiredError` reaches the dispatcher. `toPublicAppError` mapped it to `tool_execution_failed`: "The tool failed unexpectedly. Please try again."
- **The chat showed no repair on that turn.** The function that derives the offer (now `connectNudgesFromDispatch`) read only the floor's refusal code. The Reconnect offer came on the next turn, after the user retried.
- **The scope of the problem is small now.** After #1748, the native Google tools are `contacts.search`, `contacts.list`, `contacts.get`, and `sheets.append_values`. The Google MCP path already maps a refused grant to `mcp_reauth_required`.

## Decisions

1. **The tool seam owns the map.** `classifyToolFailure` in `packages/assistant/src/tool-runtime/internal/tool-failure.ts` maps a typed integration failure to a catalog code. An integration throws its own tagged class and never imports the catalog. Each other throw goes to `toPublicAppError` as before.
2. **The map is a closed union with an exhaustive switch.** One constructor list, `KNOWN_TOOL_FAILURES` (`GoogleCredentialSelectionError`, `GoogleReauthRequiredError`), gives both the runtime check and the union. The switch on `_tag` ends in `assertNever`, so a new class in the list does not compile until it has a code, and no arm can be dead. `GoogleReauthRequiredError` gets a `_tag` for this.
3. **Three catalog entries, each with an `integration` param:** `connection_required` (fix `connect`), `reauth_required` (fix `reconnect`), and `scope_required` (fix `reconnect`). The param is the integration of the tool that failed, because the user reconnects what the tool reads. The message states the fact only. The `fix` carries the repair.
4. **A direct call that fails with a `connect` or `reconnect` fix carries the connect nudge.** `connectNudgesFromDispatch` reads the `fix` of a `failed` result as well as the floor's refusal code. So on a direct call, the Reconnect offer comes on the turn where the failure happened. *Changed 2026-12-07:* a read inside `system.code_run` gets the offer from the ledger of the run (amendment decision 2).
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

- **A failed direct call with a reconnect fix now shows an offer.** This includes `mcp_reauth_required`. *Changed 2026-12-07:* only a reconnect fix that names its credential gives an offer, so `integration_unavailable` from contacts gives none (amendment decision 1). `account_read_failed` gets no offer: it occurs only in the `failures` list of a `contacts.search` result that succeeded. The web shows no offer for an integration that is connected, or for a slug with no connect flow (`mcp`). The card of the failed call stays.
- **Two codes name a missing scope, at two points.** The floor's `missing_scope` (a `ToolUnavailabilityCode`) is still never produced: a Google row that fails the connected rule reads as `needs_reauth` at the floor. The execution code `scope_required` comes from the Google client when the tool runs, for the contacts tools and `sheets.append_values`.

## Amendment 2026-12-07 — the repair contract

Owner decisions, 2026-12-07. Before this amendment, the "Open" section listed four items that needed a decision on the repair contract. The owner decided them in one review. This section replaces that list. The decisions above stay, except where this section changes them.

### Why

- **A slug is not a target.** An offer held only `{ integration, action }` (`chatConnectNudgeSchema`). One Google row is one Google account, and many slugs use it. When a second Google account is healthy, the slug reads as connected, so the web hid the offer for the account that failed. The slug `mcp` names no connection.
- **A script hid the repair.** `hostReadOutcome` turned a nested `reauth_required` into a `failed` refusal (`failedHostRefusalOf`). The script saw a `RunError` with no catalog code, and `system.code_run` carried no offer.
- **A partial Contacts grant read as connected.** The registry admitted Contacts with either Contacts scope, but each source needs its own scope.

### Decisions

1. **An offer points at the credential, by its address, and states what it needs.** For Google, the target is the Google account by its address. For MCP, the target is the MCP connection by its id. The need is a new sign-in (`reauth`), or the scopes that are missing. The slug stays only for the icon and the text. The web hides the offer only when that credential is healthy and holds the missing scopes: this is the proof that the target is usable again. A `connect` offer (no credential exists) points at the provider, because no account exists to name. This follows run-surface.md decision 5: an address names an account.
2. **In Code Mode, the chat gets the offer from the ledger of the run, not from the value that the script returns.** Each nested read that fails with a `connect` or `reconnect` fix keeps its catalog code and its target in its ledger entry. The `system.code_run` result collects one offer for each target. So the chat shows the offer on the same turn, also when the script caught the failure. The script sees the catalog code and the fix on the `RunError`. Step 3 of [harness.md §11](../theory/harness.md#11-order-of-work) changes that error into a value (run-surface.md §4 rule 4).
3. **Contacts needs both Contacts scopes.** The rule of the `contacts` entry changes from "either scope" to "both scopes". A row that holds only one of them is a row with a missing scope, for each Contacts tool and each source. The floor, the token read, the status page, and the scope-gap banner then agree. Onboarding asks for every Google scope in one consent (ADR-0044 amendment), so a partial grant is a mistake at the consent screen, not a choice that Alfred keeps. A check for each source would add a second grant model with no use.
4. **A migration removes the reconnect offers that were stored before this amendment.** An old reconnect names no account, so it cannot show the correct account, and it cannot hide when the repair is done. A stored connect names its provider, which is all that a connect needs, so the migration keeps it in the new list. The card and the text of the failure stay, so the history keeps the fact. The parser reads only the new shape. The old rows with `nonExecution: true` stay as they are: they change only the display of old cards.
5. **The button of an offer repairs its target directly, and the user comes back to the same chat.** For Google, it starts the Google consent with the address of the account as the login hint, and with every Google scope. So the user cannot repair the wrong account by mistake. For MCP, it starts the reconnect of that connection. For `connect`, it starts the connect flow of the provider. Before this amendment, the button opened the page of the integration, and the user found the account there.

### Consequences

- **Each repair names one account.** Two failed accounts give two offers. A healthy account does not hide the offer of an account that failed.
- **A script that catches a failure still gives the repair.** The model reads the code in the script; the user sees the offer in the chat.
- **A user who granted only one Contacts scope sees Contacts as "needs permission"** on the status page, and one reconnect repairs it. Before, Saved Contacts worked and Other Contacts failed with an error outside the union.
- **Old chat turns lose their reconnect offers.** Their failed cards stay.

### As built

- **The contract.** `credentialRepairSchema` in `@alfred/contracts/app-errors` holds the target and the need. A `reconnect` fix carries it as `repair`, through `withRepair` or the `repair` option of `AppError`. `publicAppErrorFromStored` keeps a stored repair, so a replay offers the same repair. An offer is `chatConnectNudgeSchema`: a connect names its integration, and a reconnect adds its `repair`. A call carries a list, `connectNudges`, one for each target (`connectNudgeKey`).
- **Where a repair comes from.** `classifyToolFailure` names the Google row of a `GoogleCredentialSelectionError`. The owned token read turns a refused refresh into `needs_reauth` with its row, so a native Google tool always names its row. `mcp.call` names its connection on `mcp_reauth_required`. The floor names the oldest row that fails the connected rule (`floorRepair`). A reconnect that names no credential gives no offer.
- **Code Mode.** A failed script read keeps its catalog code on the guest's `RunError` and its offers on its ledger entry. The `system.code_run` result lists them as `repairs`, and its effects carry them as `connectNudges`, so a replay keeps them.
- **Contacts.** The read rule of a Google entry is a `ScopeRule`, `readScopes`: `anyOf` or `allOf`. Contacts is `allOf` both scopes. `missingScopes` names what a reconnect must grant.
- **Old rows.** Migration `0192_chat_offer_targets` moves a stored connect into `connectNudges` and removes a stored reconnect.
- **The button.** It opens the connect route of the target in the authorization tab. A Google target adds `loginHint` (the address), and every offer adds `returnTo` (the chat thread). Both names are in `@alfred/contracts/oauth-return`. The Google, GitHub, Vercel, and MCP connect routes check `returnTo` with `sameOriginPathSchema` and carry it in the signed OAuth state. Each callback ends on that path after a success. A failure still ends on the integrations page, which shows the reason.

### Residual risk

- The refusal inside a script is still an exception until step 3. A script that catches it can still drop the code from its return; the ledger keeps the offer.
- The proof that a target is usable again reads the stored state of the credential. A credential that Google refuses on the next call reads as healthy until that call.
- A Google MCP connection target goes through the Google connect route with no login hint, because the offer names the connection, not the account. Google can then show its account picker.
- The GitHub callback with no `code` (`setup_action=update`) goes on to the GitHub MCP connect, which does not keep `returnTo`.
