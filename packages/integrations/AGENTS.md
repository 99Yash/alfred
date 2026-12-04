# Alfred Integrations Guidance

`@alfred/integrations` owns provider clients, OAuth exchanges, webhook verification, and provider-to-Alfred translation.

## Network Boundaries

- Every external HTTP call needs a timeout or passed `AbortSignal`.
- Gate every Gmail mailbox mutation through `gmailMailboxWritesEnabled()`; do not inspect the underlying environment field directly.
- Resolve stored Google OAuth tokens with `getFreshAccessToken(credentialId)`; do not read `accessToken` directly or call `refreshAccessToken` from application code. The credential boundary serializes expiring-token refreshes and persists `needs_reauth` when Google revokes a grant. A deliberately non-mutating forensic script may inspect a persisted, unexpired token only when refreshing would violate its read-only contract; document that exception in the script.
- Bound and redact non-OK response bodies before returning or logging errors. Never log complete provider responses, tokens, webhook bodies, or error objects.
- Verify webhook signatures with timing-safe comparison against the raw body before parsing it.
- Send an idempotency key on each retryable provider write that supports one.

## Provider Payloads

- Keep provider wire shapes and pagination inside the provider module. Export Alfred-shaped results, not SDK or API payloads.
- Keep credentials and environment lookup outside reusable provider logic; accept validated configuration through the package boundary.
