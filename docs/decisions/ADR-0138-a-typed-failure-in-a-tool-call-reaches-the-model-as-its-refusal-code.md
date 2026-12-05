---
status: accepted
---
# ADR-0138 — A typed failure in a tool call reaches the model as its refusal code

**Status.** Accepted; built by typed-failures PR 2. Owner decisions, 2026-12-05. Extends [ADR-0072](./ADR-0072-chat-failure-taxonomy-is-structured-not-sniffed.md) (structure first, never sniff) from the chat seam to the tool seam. Keeps the rule of [ADR-0070](./ADR-0070-persistence-poison-resistance-a-non-progressing.md) that exception text never reaches the model or `execute_error`. Uses [ADR-0129](./ADR-0129-effect-is-an-allowed-dependency-and-the-migration-is-gradual.md) (Effect may be adopted per module). Plan: [typed-failures-v1.md](../plans/typed-failures-v1.md). Theory: [harness.md §3.4](../theory/harness.md#34-refusals).

## Problem

The health floor refuses a call before it runs, with `not_connected`, `needs_reauth`, or `missing_scope`. When the call itself finds the same fact, the model got another answer:

- A dead Google refresh token during `sheets.append_values` or `contacts.*` gave `tool_execution_failed` with `fix: retry`. The model told the user to try again. The repair prompt came only on the next turn, from the floor.
- A Google credential with no active row or without the scope (`GoogleCredentialSelectionError`) gave `tool_execution_failed`. Nothing produced `missing_scope`.
- A Google Workspace MCP server that needed a new consent gave `mcp_reauth_required` with `fix: reconnect mcp`. The repair is the Google reconnect of that slug.
- An HTTP 401 or 429 on a built-in tool gave `retry`, with no delay.

## Decisions

1. **One name for one fact.** The catalog has `not_connected`, `needs_reauth`, and `missing_scope`, the names of the floor (`ToolUnavailabilityCode`). Each takes an integration slug. `mcp_reauth_required` is deleted and becomes `needs_reauth`. The plan's names `connection_required`, `reauth_required`, and `scope_required` are not used.
2. **The seam owns the map.** `classifyToolFailure(err, { integration, fallback? })` in `packages/assistant/src/tool-runtime/internal/tool-failure.ts` replaces `toPublicAppError`. The dispatch catch sites and the per-source catch of `contacts.search` call it. An integration package throws its own typed failure and never imports the catalog.
3. **The map is exhaustive over a declared list.** `KNOWN_FAILURES` lists the classes. The classifier switches on `_tag` with an `assertNever` default, so a class added to the list fails to compile until it is mapped.
4. **The Google failures are Effect `Data.TaggedError` classes.** `GoogleReauthRequiredError` and `GoogleCredentialSelectionError` live in `packages/integrations/src/google/errors.ts`, the one file in that package that imports `effect`. The lint fence allows it there, and the fence message now says "only in the files that adopted it" (ADR-0129). `HttpError` stays a plain class with `_tag`, because `@alfred/contracts` goes into the web bundle and ADR-0129 keeps `effect` out of it.
5. **The map:**

   | Failure | Code | Integration |
   | --- | --- | --- |
   | `GoogleReauthRequiredError` | `needs_reauth` | the tool's Google slug; any other tool gets the fallback |
   | `GoogleCredentialSelectionError`, `connection_required` | `not_connected` | the slug of the authority (`googleAuthoritySlug`) |
   | `GoogleCredentialSelectionError`, `scope_required` | `missing_scope` | the slug of the authority |
   | `HttpError` 400, 413, 422 | `upstream_rejected_input` | as before |
   | `HttpError` 401 | `needs_reauth` | the tool's slug, only for a live provider slug |
   | `HttpError` 429 | `provider_rate_limited` | the tool's slug if it is a provider; `retryAfterSeconds` from `Retry-After` |
   | MCP consent or authorization failure | `needs_reauth` | the built-in's slug, or `mcp` for a user-added server |
   | MCP `insufficient_scope` | `missing_scope` | the same |
   | anything else | the fallback | — |

6. **Proof by the compiler, no new test** (owner decision). The `assertNever` default closes the switch. The branded public message closes the text door. The catalog producer check proves that each new code has a producer.

## Not in scope

- **A Google MCP 401 after the token renew fails.** The broker returns an ambiguous outcome, because the call may have applied. Its envelope has no code. This is a question about effect certainty, not about a failure code.
- **An HTTP 403.** It can mean a missing scope or a resource that the account cannot reach. The status alone does not say which, so it stays the fallback. The built-in Google tools check the scope before the call, so a scope gap gives `missing_scope` there.
- **`McpClientError` `token_rejected` and `admission_full`, and `CredentialVaultError`.** They stay the fallback.
- **The nudge from a failed result's `fix`, and the web reading `fix`.** That is PR 3. The model reads the code and the `fix` now, so it tells the user on the first turn.
- **Other error classes.** They move to `Data.TaggedError` when a change touches them (ADR-0129, gradual).

## Residual risk

- **A new typed class that nobody adds to `KNOWN_FAILURES`** reaches the model as the fallback. The compiler cannot see a class that is not in the list.
- **The HTTP status map is runtime only.** A provider that answers 401 for a reason other than the credential gives `needs_reauth`.
- **A stored row with `mcp_reauth_required`** replays as `tool_execution_failed`, as every deleted code does.
- **The Google MCP path cannot tell "no Google row" from "the row needs a new consent".** Both give `needs_reauth`.
