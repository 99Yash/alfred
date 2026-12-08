import { Errors } from "@alfred/contracts";
import { withoutCallbackOutcome } from "@alfred/contracts/oauth-callback-error";
import {
  OAUTH_RETURN_TO_PARAM,
  SAME_ORIGIN_PATH_MAX_LENGTH,
  sameOriginPathSchema,
  type SameOriginPath,
} from "@alfred/contracts/oauth-return";
import { serverEnv } from "@alfred/env/server";
import { t } from "elysia";

/** The connect-route query field for the web path that the callback returns to. */
export const returnToQuery = {
  [OAUTH_RETURN_TO_PARAM]: t.Optional(
    t.String({ minLength: 1, maxLength: SAME_ORIGIN_PATH_MAX_LENGTH }),
  ),
};

/** The part of a signed OAuth state that names where the callback ends. */
export interface ReturnToState {
  returnTo?: SameOriginPath;
}

/**
 * The return path for the signed state, ready to spread. A path off the web origin is a 400, so
 * no link can send the callback to another site. The outcome of an earlier callback is removed,
 * so a retry from a page that shows a refusal does not end on that refusal.
 */
export function returnToState(raw: string | undefined): ReturnToState {
  if (raw === undefined) return {};
  const parsed = sameOriginPathSchema.safeParse(raw);

  if (!parsed.success) throw Errors.BadRequestError(`${OAUTH_RETURN_TO_PARAM} must be a web path`);

  // A base for the parse only. The path stays on the web origin, which the schema proved.
  const url = new URL(parsed.data, "http://web.invalid");
  withoutCallbackOutcome(url.searchParams);

  return { returnTo: sameOriginPathSchema.parse(`${url.pathname}${url.search}${url.hash}`) };
}

/** The web URL of a path that the signed state carried. */
export function webUrl(path: SameOriginPath | `/${string}`): string {
  return `${serverEnv().CORS_ORIGIN}${path}`;
}

/**
 * The web URL where a failed callback ends: the return path of the repair, or the integrations
 * page, with the callback error param added. The root layout shows the reason on any page, so a
 * failed repair ends where the user started (ADR-0138 amendment 2026-12-07, decision 5).
 */
export function failedCallbackUrl(
  returnTo: SameOriginPath | undefined,
  errorParam: { key: string; value: string },
): string {
  const url = new URL(returnTo ?? "/integrations", serverEnv().CORS_ORIGIN);
  url.searchParams.set(errorParam.key, errorParam.value);

  return `${serverEnv().CORS_ORIGIN}${url.pathname}${url.search}${url.hash}`;
}

/** The query that hands the return path on to the next connect route. Empty when none. */
export function returnToSearch(returnTo: SameOriginPath | undefined): string {
  return returnTo === undefined
    ? ""
    : `?${new URLSearchParams({ [OAUTH_RETURN_TO_PARAM]: returnTo }).toString()}`;
}
