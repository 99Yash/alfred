import { Errors } from "@alfred/contracts";
import { OAUTH_RETURN_TO_PARAM, sameOriginPathSchema } from "@alfred/contracts/oauth-return";
import { serverEnv } from "@alfred/env/server";
import { t } from "elysia";

/** The connect-route query field for the web path that the callback returns to. */
export const returnToQuery = {
  [OAUTH_RETURN_TO_PARAM]: t.Optional(t.String({ minLength: 1, maxLength: 2000 })),
};

/** The part of a signed OAuth state that names where the callback ends. */
export interface ReturnToState {
  returnTo?: string;
}

/**
 * The return path for the signed state, ready to spread. A path off the web origin is a 400, so
 * no link can send the callback to another site.
 */
export function returnToState(raw: string | undefined): ReturnToState {
  if (raw === undefined) return {};
  const parsed = sameOriginPathSchema.safeParse(raw);

  if (!parsed.success) throw Errors.BadRequestError(`${OAUTH_RETURN_TO_PARAM} must be a web path`);

  return { returnTo: parsed.data };
}

/** The web URL of a path that the signed state carried. */
export function webUrl(path: string): string {
  return `${serverEnv().CORS_ORIGIN}${path}`;
}
