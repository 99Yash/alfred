/**
 * The tool seam's map from a typed integration failure to a catalog code (typed-failures plan
 * section 3.3, ADR-0138). The seam owns the map: an integration throws its own tagged class and
 * never imports the catalog. Anything not listed here goes to `toPublicAppError`.
 */
import { assertNever, type IntegrationSlug } from "@alfred/contracts";
import {
  accountRepair,
  publicAppError,
  toPublicAppError,
  withRepair,
  type PublicAppError,
} from "@alfred/contracts/app-errors";
import {
  GoogleCredentialSelectionError,
  GoogleReauthRequiredError,
} from "@alfred/integrations/google";

/**
 * The failures this seam classifies. The runtime check and the union both come from this list, so
 * a new class here does not compile until the switch maps it, and a switch arm is never dead.
 */
const KNOWN_TOOL_FAILURES = [GoogleCredentialSelectionError, GoogleReauthRequiredError] as const;

type KnownToolFailure = InstanceType<(typeof KNOWN_TOOL_FAILURES)[number]>;

/** A throw this seam maps to its own catalog code, never to the fallback. */
export function isKnownToolFailure(err: unknown): err is KnownToolFailure {
  return KNOWN_TOOL_FAILURES.some((known) => err instanceof known);
}

/**
 * The public failure for a throw out of a tool of `integration`. The tool's integration names the
 * repair, because the user reconnects what the tool reads, not the provider's authority name.
 */
export function classifyToolFailure(
  err: unknown,
  integration: IntegrationSlug,
  fallback?: PublicAppError,
): PublicAppError {
  if (!isKnownToolFailure(err)) return toPublicAppError(err, fallback);

  switch (err._tag) {
    case "GoogleCredentialSelectionError": {
      const { failure } = err;

      switch (failure.reason) {
        case "connection_required":
          return publicAppError("connection_required", { integration });
        // The repair names the row, so the offer reconnects the account that failed
        // (ADR-0138 amendment 2026-12-07).
        case "reauth_required":
          return withRepair(
            publicAppError("reauth_required", { integration }),
            accountRepair({ provider: "google", ...failure.account }, { kind: "reauth" }),
          );
        case "scope_required":
          return withRepair(
            publicAppError("scope_required", { integration }),
            accountRepair(
              { provider: "google", ...failure.account },
              { kind: "scopes", scopes: [...failure.missing] },
            ),
          );
        default:
          return assertNever(failure, "GoogleCredentialSelectionError failure");
      }
    }

    // The native tools read the token through the owned read, which turns this into a selection
    // error with its row. Only a path that refreshes on its own reaches this arm, with no row.
    case "GoogleReauthRequiredError":
      return publicAppError("reauth_required", { integration });
    default:
      return assertNever(err, "known tool failure");
  }
}
