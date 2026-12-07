import { z } from "zod";

/**
 * The connect-route query key for the web path that the callback returns to. A repair offer sends
 * its chat thread here, so the repair ends on the same thread (ADR-0138 amendment, decision 5).
 */
export const OAUTH_RETURN_TO_PARAM = "returnTo";

/** The Google connect-route query key for the address that the consent screen must sign in. */
export const OAUTH_LOGIN_HINT_PARAM = "loginHint";

/**
 * The connect-route query key for the account that a repair must sign in (the Google OpenID `sub`,
 * which is the row's `accountId`). The signed state carries it, and the callback refuses another
 * account (ADR-0138 amendment 2026-12-07, decision 5).
 */
export const OAUTH_EXPECTED_ACCOUNT_PARAM = "accountId";

/** The longest return path. The query check and the schema share it. */
export const SAME_ORIGIN_PATH_MAX_LENGTH = 2000;

/**
 * A path on the web origin. It starts with one `/`. A browser reads `//host` and `/\host` as
 * another origin, so both are refused, and so is any backslash or control character. The parse
 * gives a `SameOriginPath`, so the handshake and the redirect take only a checked path.
 */
export const sameOriginPathSchema = z
  .string()
  .max(SAME_ORIGIN_PATH_MAX_LENGTH)
  .startsWith("/")
  // oxlint-disable-next-line no-control-regex -- the control range is the point of the check.
  .refine((value) => !/^\/[/\\]/.test(value) && !/[\\\u0000-\u001f\u007f]/.test(value), {
    message: "Not a same-origin path",
  })
  .brand<"SameOriginPath">();

export type SameOriginPath = z.infer<typeof sameOriginPathSchema>;
