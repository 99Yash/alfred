/**
 * What the model reads when a tool throws (typed-failures-v1 PR 2). A tool throws its own typed
 * failure, and this seam maps it to a catalog code with a `fix`. An integration package never
 * imports the catalog. A throw that is not an `AppError` and not in `KNOWN_FAILURES` becomes the
 * caller's fallback, so exception text never reaches the model (ADR-0070).
 */

import {
  assertNever,
  googleAuthoritySlug,
  HttpError,
  isGoogleSlug,
  isIntegrationSlug,
  isLiveProviderSlug,
  type IntegrationSlug,
} from "@alfred/contracts";
import {
  AppError,
  FALLBACK_APP_ERROR_CODE,
  publicAppError,
  type PublicAppError,
} from "@alfred/contracts/app-errors";
import {
  GoogleCredentialSelectionError,
  GoogleReauthRequiredError,
} from "@alfred/integrations/google";

/** Add a class here, and the switch in `classifyToolFailure` fails to compile until it maps the tag. */
const KNOWN_FAILURES = [
  GoogleReauthRequiredError,
  GoogleCredentialSelectionError,
  HttpError,
] as const;

type KnownFailure = InstanceType<(typeof KNOWN_FAILURES)[number]>;

function knownFailure(err: unknown): KnownFailure | undefined {
  for (const failure of KNOWN_FAILURES) {
    if (err instanceof failure) return err;
  }

  return undefined;
}

export interface ToolFailureContext {
  /** The integration of the tool that threw. A reconnect of a provider slug repairs it. */
  readonly integration: IntegrationSlug;
  /** What an unknown throw becomes. Defaults to `tool_execution_failed`. */
  readonly fallback?: PublicAppError;
}

export function classifyToolFailure(err: unknown, context: ToolFailureContext): PublicAppError {
  if (err instanceof AppError) return err.public;
  const fallback = context.fallback ?? publicAppError(FALLBACK_APP_ERROR_CODE);
  const known = knownFailure(err);

  if (known === undefined) return fallback;

  switch (known._tag) {
    case "GoogleReauthRequiredError":
      // The tool's own Google row failed its refresh, so the reconnect of that slug repairs it.
      return isGoogleSlug(context.integration)
        ? publicAppError("needs_reauth", { integration: context.integration })
        : fallback;
    case "GoogleCredentialSelectionError": {
      // The authority names the slug whose reconnect asks for the missing scopes.
      const integration = googleAuthoritySlug(known.authority);

      switch (known.reason) {
        case "connection_required":
          return publicAppError("not_connected", { integration });
        case "scope_required":
          return publicAppError("missing_scope", { integration });
        default:
          return assertNever(known.reason, "GoogleCredentialSelectionError reason");
      }
    }

    case "HttpError":
      return classifyHttpFailure(known, context.integration, fallback);
    default:
      return assertNever(known, "known tool failure");
  }
}

/**
 * A per-input rejection (400/413/422) gets `correct_input`, because `retry` would resend a call
 * that cannot pass. A 401 asks for a reconnect only when the tool calls a provider that the user
 * connects. A 403 stays the fallback: it can mean a missing scope or a resource that the account
 * cannot reach, and the status alone does not say which.
 */
function classifyHttpFailure(
  err: HttpError,
  integration: IntegrationSlug,
  fallback: PublicAppError,
): PublicAppError {
  if (err.perInputPermanent) {
    return publicAppError("upstream_rejected_input", {
      // A provider that is not a slug, such as an embedding vendor, gets generic wording.
      ...(isIntegrationSlug(err.provider) ? { integration: err.provider } : {}),
      status: err.status,
    });
  }

  const provider = isLiveProviderSlug(integration) ? integration : undefined;

  if (err.status === 401 && provider !== undefined) {
    return publicAppError("needs_reauth", { integration: provider });
  }

  if (err.status === 429) {
    return publicAppError("provider_rate_limited", {
      ...(provider === undefined ? {} : { integration: provider }),
      ...(err.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: err.retryAfterSeconds }),
    });
  }

  return fallback;
}
