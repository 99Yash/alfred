import { z } from "zod";

/**
 * One session as a script on the web origin may read it. It omits `token`, `ipAddress`, and
 * `userAgent`: `token` is the value behind the HttpOnly cookie, so a script must not read it.
 * A `z.object` strips unknown keys, so a new Better Auth session field stays on the server until
 * this schema names it. `z.coerce.date()` reads a `Date` from Better Auth's API and an ISO string
 * from its JSON response.
 */
const authSessionSchema = z.object({
  id: z.string(),
  userId: z.string(),
  expiresAt: z.coerce.date(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

/** The `/api/auth/get-session` response. The SPA reads only `user`. */
export const authSessionResponseSchema = z.object({
  user: z.looseObject({ id: z.string() }),
  session: authSessionSchema,
});

export type AuthSessionResponse = z.infer<typeof authSessionResponseSchema>;

/**
 * The `/api/auth/list-sessions` response. A bare array, because the Better Auth client reads this
 * path with its own protocol shape. Without `token`, `/api/auth/revoke-session` cannot take a row
 * from this list. `/api/auth/revoke-other-sessions` needs no token.
 */
export const authSessionListResponseSchema = z.array(authSessionSchema);

export type AuthSessionListResponse = z.infer<typeof authSessionListResponseSchema>;
