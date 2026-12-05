/**
 * The typed failures of the Google client. Each is an Effect `Data.TaggedError` (ADR-0129), so a
 * classifier switches on `_tag`. They carry no public copy: the message is a log message, and the
 * tool dispatch seam maps each one to a catalog code (`docs/plans/typed-failures-v1.md`).
 */

import type { GoogleAuthority } from "@alfred/contracts";
import { Data } from "effect";

/**
 * `invalid_grant`: the refresh token is dead (revoked, password reset, or 6 months unused).
 * The app is In Production, so the Testing-mode 7-day expiry does not apply.
 * Only re-consent fixes it; callers mark the credential `needs_reauth`.
 */
export class GoogleReauthRequiredError extends Data.TaggedError("GoogleReauthRequiredError")<{
  readonly message: string;
}> {
  constructor(detail: string) {
    super({
      message: `[google.oauth] refresh token revoked or expired — re-consent required: ${detail}`,
    });
  }
}

/** No active row (`connection_required`), or no active row that holds the authority (`scope_required`). */
export type GoogleCredentialSelectionReason = "connection_required" | "scope_required";

export class GoogleCredentialSelectionError extends Data.TaggedError(
  "GoogleCredentialSelectionError",
)<{
  readonly authority: GoogleAuthority;
  readonly reason: GoogleCredentialSelectionReason;
  readonly message: string;
}> {
  constructor(authority: GoogleAuthority, reason: GoogleCredentialSelectionReason) {
    super({ authority, reason, message: `[google.credentials] ${authority}: ${reason}` });
  }
}
