# Alfred Contracts Guidance

`@alfred/contracts` owns browser-safe cross-boundary schemas and their inferred types, shared wire enums, client-visible limits, and small pure boundary helpers. Replicache keys, mutator arguments, and synced read models belong in `@alfred/sync`, not here.

## Placement

- Define a schema once and export its `z.infer` type; do not maintain a parallel interface.
- Keep implementation-only constants and schemas in their owning package. A value belongs here only when browser and server must agree on it.
- Add reusable JSON parsing, traversal, error-text, or serialization behavior here. Do not copy a local cast helper into a different package.

## Guard Choice

- `isRecord` rejects errors, SDK instances, and other class instances. To read a field off one of them, narrow with `isIndexable` and read the field with `Reflect.get`. A `Date` passes `isIndexable` and fails `isRecord`, so pick the guard that matches the claim.
- `getPath` returns `unknown` on purpose. The caller narrows the result with a schema.

## Errors And Identity

- `HttpError` is a provider's failure to us; `ApiError` is our failure to a client. Build the first with `httpErrorFromResponse` and test it with `isHttpError`. Do not copy a status by hand from one to the other.
- Bound and redact anything derived from a response body with `summarizeBody` / `redactSecrets` before it reaches a log, and `sanitizeErrorMessage` before it reaches a model. A raw upstream body riding an error is how credentials leak.
- Canonicalize identity values with `canonicalizeIdentityValue` before comparison, deduplication, or stable-ID minting; reducers and mint chokepoints must share that one normalization rule.
- Keep the documented semantics of canonical serialization and hashing. These operations can accept values that are not plain JSON records.
