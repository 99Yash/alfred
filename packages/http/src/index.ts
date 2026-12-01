import { auth } from "@alfred/auth";
import {
  authSessionListResponseSchema,
  authSessionResponseSchema,
  type AuthSessionResponse,
} from "@alfred/contracts/auth-session";
import { db } from "@alfred/db";
import { createRedisConnection, type BoundedRedis } from "@alfred/db/redis";
import { sql } from "drizzle-orm";
import { type Context, Elysia } from "elysia";
import { agent } from "./agent";
import { approvalsRoutes } from "./approvals";
import { chatRoutes } from "./chat";
import { connections } from "./connections";
import { integrationsRoutes } from "./integrations";
import { mcpIntegrationRoutes } from "./mcp";
import { meRoutes } from "./me";
import { authMacro } from "./middleware/auth";
import { errorHandler } from "./middleware/error-handler";
import { requireOnboarded } from "./middleware/onboarding";
import { requestBodyLimit } from "./middleware/body-limit";
import { securityHeaders } from "./middleware/security-headers";
import {
  clearSessionTokenCache,
  getSessionCached,
  invalidateSessionToken,
} from "./middleware/session-cache";
import { onboardingRoutes } from "./onboarding";
import { sharingRoutes } from "./sharing";
import { events } from "./realtime/events";
import { skillsRoutes } from "./skills";
import { replicache } from "./sync/replicache";
import { isAllowedBetterAuthRequest } from "./better-auth-routes";
import { assertRouteAuthInventory } from "./route-auth-inventory";
import { resendWebhookRoutes } from "./resend-webhook";
import { workflowRoutes } from "./workflows";

// The package's only entry point: no subpaths, because `exports` entries rot when files move.
// Nothing under `src/` may import this file back. The cycle boots only by export order,
// so a reorder becomes a TDZ error at startup. `.oxlintrc.json` enforces this.
// Importing it must read no env, so `auth()` is called per request in the mount.
export {
  assertRouteAuthInventory,
  authMacro,
  errorHandler,
  getSessionCached,
  invalidateSessionToken,
  requestBodyLimit,
  requireOnboarded,
  securityHeaders,
};

export type { SecurityHeadersOptions } from "./middleware/security-headers";

// Importing any binding loads every route below. The whole graph must load with
// no env, DB or Redis, so keep module-scope side effects out.
// `test/barrel-load.test.ts` catches a missing read. No gate catches a module-scope
// timer or socket, because tests run with `--test-force-exit`.
export { agent, approvalsRoutes, chatRoutes, meRoutes };

export {
  connections,
  integrationsRoutes,
  mcpIntegrationRoutes,
  onboardingRoutes,
  sharingRoutes,
  skillsRoutes,
  workflowRoutes,
};

// Realtime: only the SSE wire half lives here. A module stays in `@alfred/assistant/realtime`
// if it shares state with a background loop or the server starts or stops it (ADR-0089).
export { events };

// Replicache sync: protocol adaptation and row versions only, by the same rule.
// Domain decisions come from `@alfred/assistant` (ADR-0089).
export { replicache };

// The inferred `App` type names these, so the barrel must export them. Knip cannot see
// that reach, so each one is tagged `@public`.
/** @public The inferred `App` type names it. */
export type { PullResponse } from "./sync/pull";

/** @public The inferred `App` type names it. */
export type { PushResponse } from "./sync/push";

/**
 * The Redis handle `/ready` pings, made on first request and reused.
 * `"command"`, not `"fail-fast"`: a fresh fail-fast handle always rejects its first ping.
 * It can report "ok" where a new connection would fail, e.g. at the client limit.
 */
let readyRedisConn: BoundedRedis | undefined;

function readyRedis(): BoundedRedis {
  readyRedisConn ??= createRedisConnection("command");

  return readyRedisConn;
}

/** The session for the SPA, without the cookie token (see `authSessionResponseSchema`). */
async function readSessionResponse({
  request,
  set,
}: Pick<Context, "request" | "set">): Promise<AuthSessionResponse | null> {
  set.headers["Cache-Control"] = "private, no-store";
  let session: Awaited<ReturnType<typeof getSessionCached>>;

  try {
    session = await getSessionCached(request);
  } catch {
    return null;
  }

  // Outside the `try`: a shape drift is a loud 500, not a silent sign-out.
  return session ? authSessionResponseSchema.parse(session) : null;
}

/**
 * Better Auth's session list, without the cookie token of each row (see
 * `authSessionListResponseSchema`). Better Auth still runs the request, so its session check,
 * rate limit, and `Set-Cookie` refresh stay. A failure has no session rows, so it passes as is.
 */
async function listSessionsResponse({ request }: Pick<Context, "request">): Promise<Response> {
  const response = await auth().handler(request);

  if (!response.ok) return response;

  // A shape drift is a loud 500, never the raw rows.
  const sessions = authSessionListResponseSchema.parse(await response.json());
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.set("Cache-Control", "private, no-store");

  return new Response(JSON.stringify(sessions), { status: response.status, headers });
}

// `normalize: 'typebox'`: Elysia 1.4's `exact-mirror` cleaner logs a Union error for every
// `t.Optional` field. TypeBox `Value.Clean` is slower but works.
export const app = new Elysia({ name: "api", normalize: "typebox" })
  .use(errorHandler)
  .use(replicache)
  .use(events)
  .use(agent)
  .use(approvalsRoutes)
  .use(chatRoutes)
  .use(connections)
  .use(resendWebhookRoutes)
  .use(mcpIntegrationRoutes)
  .use(integrationsRoutes)
  .use(meRoutes)
  .use(onboardingRoutes)
  .use(sharingRoutes)
  .use(skillsRoutes)
  .use(workflowRoutes)
  .get("/health", async ({ set }) => {
    try {
      await db().execute(sql`SELECT 1`);

      return { ok: true, db: "connected" };
    } catch {
      set.status = 503;

      return { ok: false, db: "disconnected" };
    }
  })
  .get("/ready", async ({ set }) => {
    const checks: Record<string, "ok" | "error"> = {};

    try {
      await db().execute(sql`SELECT 1`);
      checks.db = "ok";
    } catch {
      checks.db = "error";
    }

    try {
      await readyRedis().ping();
      checks.redis = "ok";
    } catch {
      checks.redis = "error";
    }

    const allOk = Object.values(checks).every((value) => value === "ok");

    if (!allOk) set.status = 503;

    return { ok: allOk, checks };
  })
  .get("/api/auth/get-session", readSessionResponse)
  // Better Auth also serves the POST form. Without this override, the mount returns the raw session.
  .post("/api/auth/get-session", readSessionResponse)
  // Better Auth returns each session row with its `token`. Only GET serves this path.
  .get("/api/auth/list-sessions", listSessionsResponse)
  .onRequest(({ request }) => {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/api/auth/sign-out") {
      invalidateSessionToken(request.headers);
    }
  })
  // Deny by default (#1916): only a `BETTER_AUTH_HTTP_ROUTES` row reaches Better Auth. The empty
  // 404 is the same answer that Better Auth gives for a path it does not know.
  .mount(async (request: Request) => {
    if (!isAllowedBetterAuthRequest(request)) return new Response(null, { status: 404 });

    const response = await auth().handler(request);

    // Any forwarded Better Auth POST can change a session.
    if (request.method === "POST" && response.ok) clearSessionTokenCache();

    return response;
  });

export type App = typeof app;
