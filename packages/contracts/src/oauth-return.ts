import { z } from "zod";

/**
 * The connect-route query key for the web path that the callback returns to. A repair offer sends
 * its chat thread here, so the repair ends on the same thread (ADR-0138 amendment, decision 5).
 */
export const OAUTH_RETURN_TO_PARAM = "returnTo";

/** The Google connect-route query key for the address that the consent screen must sign in. */
export const OAUTH_LOGIN_HINT_PARAM = "loginHint";

/**
 * A path on the web origin. It starts with one `/`. A browser reads `//host` and `/\host` as
 * another origin, so both are refused, and so is any backslash or control character.
 */
export const sameOriginPathSchema = z
  .string()
  .max(2000)
  .startsWith("/")
  // oxlint-disable-next-line no-control-regex -- the control range is the point of the check.
  .refine((value) => !/^\/[/\\]/.test(value) && !/[\\\u0000-\u001f\u007f]/.test(value), {
    message: "Not a same-origin path",
  });
