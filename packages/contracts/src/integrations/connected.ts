/** The connected rule (ADR-0093). The server calls it; the web reads `GET /api/integrations`. */

import { assertNever } from "../errors";
import type { ProviderAvailability } from "../integration-availability";
import type { CredentialSpec } from "./registry";

/** `integration_credentials.status`. Only a Google refresh failure writes `needs_reauth`; a reconnect writes `active`. */
export const CREDENTIAL_STATUSES = ["active", "needs_reauth"] as const;

export type CredentialStatus = (typeof CREDENTIAL_STATUSES)[number];

/** The row fields the connected rule reads. */
export interface CredentialProofRow {
  readonly status: CredentialStatus;
  readonly scopes: Iterable<string>;
  /** `null` on a classic-OAuth GitHub row. */
  readonly installationId: string | null;
}

/**
 * The scopes that a Google read needs. The user can uncheck a scope at consent, so the rule reads
 * the grant of each row. `anyOf`: one scope is enough. `allOf`: each scope is necessary
 * (Contacts, ADR-0138 amendment 2026-12-07, decision 3).
 */
export type ScopeRule<S extends string = string> =
  | { readonly anyOf: readonly S[] }
  | { readonly allOf: readonly S[] };

/** An empty rule always passes. */
export function holdsScopes(granted: Iterable<string>, rule: ScopeRule): boolean {
  return missingScopes(granted, rule).length === 0;
}

/**
 * The scopes that a reconnect must grant so that `granted` satisfies `rule`. Empty when it does.
 * For `anyOf`, each scope of the rule, because any one of them repairs it.
 */
export function missingScopes<S extends string>(
  granted: Iterable<string>,
  rule: ScopeRule<S>,
): S[] {
  const held = new Set(granted);

  if ("anyOf" in rule) {
    return rule.anyOf.length === 0 || rule.anyOf.some((scope) => held.has(scope))
      ? []
      : [...rule.anyOf];
  }

  return rule.allOf.filter((scope) => !held.has(scope));
}

/**
 * The part of `rule` that `granted` does not satisfy, as a rule, or `null` when it does. An
 * `anyOf` stays whole, because any one of its scopes repairs it. An `allOf` keeps only its
 * missing scopes. So a repair keeps the alternatives that a flat list loses.
 */
export function unmetScopeRule<S extends string>(
  granted: Iterable<string>,
  rule: ScopeRule<S>,
): ScopeRule<S> | null {
  const missing = missingScopes(granted, rule);

  if (missing.length === 0) return null;

  return "anyOf" in rule ? rule : { allOf: missing };
}

/**
 * Google checks scopes because the user can uncheck them at consent. GitHub checks
 * `installationId` because App permissions never reach `scopes`.
 */
export function credentialSatisfies(spec: CredentialSpec, row: CredentialProofRow): boolean {
  if (row.status !== "active") return false;

  switch (spec.shape) {
    case "google_oauth":
      return holdsScopes(row.scopes, spec.readScopes);
    case "github_app":
      return row.installationId !== null;
    case "bearer":
      return true;
    default:
      return assertNever(spec, "credential shape");
  }
}

/** The row fields the account-selection rule reads. */
export type GithubAccountRow = Pick<ProviderAvailability, "installationId" | "accountLabel">;

/** A row that can mint a token *and* name the account, which is what a card and `@me` need. */
function isCompleteGithubAccount(row: GithubAccountRow): boolean {
  return row.installationId !== null && Boolean(row.accountLabel?.trim());
}

/**
 * The row that stands for "the user's GitHub account", from rows already in oldest-first
 * order. Installing the App on an org writes a second row beside the personal one, so
 * without one rule the Connected card and the tools can name different accounts. Callers
 * filter first — active, matching `accountRef`, or `credentialSatisfies` — and pass the rest.
 */
export function selectGithubAccountRow<Row extends GithubAccountRow>(
  rows: readonly Row[],
): Row | undefined {
  return (
    rows.find(isCompleteGithubAccount) ?? rows.find((row) => row.installationId !== null) ?? rows[0]
  );
}
