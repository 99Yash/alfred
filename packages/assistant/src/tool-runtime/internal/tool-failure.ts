/**
 * The tool seam's map from a typed integration failure to a catalog code (typed-failures plan
 * section 3.3, ADR-0138). The seam owns the map: an integration throws its own tagged class and
 * never imports the catalog. Anything not listed here goes to `toPublicAppError`.
 */
import { assertNever, type IntegrationSlug } from "@alfred/contracts";
import {
  publicAppError,
  toPublicAppError,
  type PublicAppError,
} from "@alfred/contracts/app-errors";
import {
  GoogleCredentialSelectionError,
  GoogleReauthRequiredError,
} from "@alfred/integrations/google";

/** The failures this seam classifies. A new member does not compile until the switch maps it. */
type KnownToolFailure = GoogleCredentialSelectionError | GoogleReauthRequiredError;

function knownToolFailure(err: unknown): KnownToolFailure | undefined {
  if (err instanceof GoogleCredentialSelectionError || err instanceof GoogleReauthRequiredError) {
    return err;
  }

  return undefined;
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
  const known = knownToolFailure(err);

  if (known === undefined) return toPublicAppError(err, fallback);

  switch (known._tag) {
    case "GoogleCredentialSelectionError":
      switch (known.reason) {
        case "connection_required":
          return publicAppError("connection_required", { integration });
        case "scope_required":
          return publicAppError("scope_required", { integration });
        default:
          return assertNever(known.reason, "GoogleCredentialSelectionError reason");
      }

    case "GoogleReauthRequiredError":
      return publicAppError("reauth_required", { integration });
    default:
      return assertNever(known, "known tool failure");
  }
}
