---
id: raw-session-object
section: Backend
status: review
rung: ast
feasibility: low
---

# Never return the raw session object from a route.

Parse it through a contract schema that names each field, as `authSessionResponseSchema` in `@alfred/contracts/auth-session` does.

Why: a Better Auth session row carries `token`, the value behind the HttpOnly cookie. A script on the web origin that reads the response can use the session from another machine until it ends. Example: `/api/auth/get-session` in #1896 and `/api/auth/list-sessions` in #1867.

## Bad

```ts
.get("/api/auth/get-session", async ({ request }) => {
  const session = await getSessionCached(request);

  return session;
})
```

## Good

```ts
.get("/api/auth/get-session", async ({ request }) => {
  const session = await getSessionCached(request);

  return session ? authSessionResponseSchema.parse(session) : null;
})
```

## Mechanism

AST: a rule could fail a route handler that returns a value of the `getSessionCached` or `auth().api` session type. A session that passes through a helper or a spread would hide from it. A Better Auth endpoint that the mount serves is not in the Elysia route table, so only a review of each Better Auth upgrade finds a new one.

## Hits

- #1896 packages/http/src/index.ts: /api/auth/get-session returned the raw session with token
