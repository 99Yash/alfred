# Alfred HTTP Guidance

`@alfred/http` owns Alfred's Elysia transport adapters and the composed root `app`. Its derived `App`
type is the Eden client contract. `apps/server` adds process lifecycle, server middleware, the Node adapter,
and the listener around this app.

## Load Boundary

- Importing `@alfred/http` must not read service environment or start a database, Redis connection, or
  socket. Keep resource construction inside request-time functions.
- Better Auth needs the server environment and database adapter. The final mount must call `auth()` inside
  its request handler, not while the barrel loads.
- The session cache has one pre-existing unref'd sweep timer. Do not add another module-scope handle.

## Routes

- Do not change the root app's route order, health and readiness checks, cached-session endpoint, sign-out
  invalidation hook, or final Better Auth mount without a product reason.
- Keep routes thin: authentication, authorization, transport validation, domain delegation, and response
  mapping. Product behavior belongs in `@alfred/assistant`.
