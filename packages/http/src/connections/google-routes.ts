import { logger } from "@alfred/logging";
import {
  credentialActService,
  Errors,
  integrationRoutePrefix,
  isGoogleFeature,
  type CredentialProvider,
  type GoogleFeature,
} from "@alfred/contracts";
import { parseOAuthCallbackErrorCode } from "@alfred/contracts/oauth-callback-error";
import { OAUTH_EXPECTED_ACCOUNT_PARAM } from "@alfred/contracts/oauth-return";
import { serverEnv } from "@alfred/env/server";
import { buildAuthorizeUrl, exchangeCode, scopesForFeatures } from "@alfred/integrations/google";
import { Elysia, t } from "elysia";
import {
  ingestionQueue,
  resolveWorkflowRecoveryTarget,
} from "@alfred/assistant/connections/ingestion";
import {
  disconnectGoogleCredentialConnection,
  GoogleCredentialNotFoundError,
  oauthHandshake,
  openConnect,
  publishGoogleCallbackCompleted,
  settleConnect,
  type OAuthHandshakeState,
  upsertGoogleCredentialConnection,
} from "@alfred/assistant/connections";
import { syncGoogleWorkspaceConnections } from "@alfred/assistant/connections/mcp";
import { authMacro } from "../middleware/auth";
import { readOnboarding, requireOnboarded } from "../middleware/onboarding";
import { failedCallbackUrl, returnToQuery, returnToState } from "./return-to";

/**
 * Google connect. `state` is HMAC-signed `(userId, nonce)`. The CSRF defense is the
 * Redis nonce, consumed once on callback.
 */

/** A post-callback failure must not send the user to an OAuth error page. */
async function bestEffort(label: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    logger.warn({ err }, `[google.callback] ${label}`);
  }
}

const PROVIDER = "google" satisfies CredentialProvider;

const handshake = oauthHandshake(PROVIDER);

type GoogleTokens = Awaited<ReturnType<typeof exchangeCode>>;

/** The steps of the callback that reach a service. A test passes its own. */
interface GoogleCallbackSteps {
  complete(rawState: string): Promise<OAuthHandshakeState>;
  exchangeCode(code: string): Promise<GoogleTokens>;
  /** Writes the credential, starts its follow-up work, and gives the web path to end on. */
  connect(state: OAuthHandshakeState, tokens: GoogleTokens): Promise<string>;
}

const GOOGLE_CALLBACK_STEPS: GoogleCallbackSteps = {
  complete: (rawState) => handshake.complete(rawState),
  exchangeCode,
  connect: connectGoogleAccount,
};

/** The web URL where the Google callback ends. Only a `connect` writes. */
export async function googleCallbackLocation(
  query: { readonly state: string; readonly code?: string; readonly error?: string },
  steps: GoogleCallbackSteps = GOOGLE_CALLBACK_STEPS,
): Promise<string> {
  // `complete` consumes the nonce, so a captured `state` is single-use. A refusal spends it too.
  const state = await steps.complete(query.state);

  return settleConnect({ id: state.connectionActId, userId: state.userId }, async () => {
    // Google sends `error` and no `code` when the user cancels the consent (RFC 6749
    // §4.1.2.1). The page where the repair started shows the reason.
    if (!query.code) {
      return {
        end: { outcome: "refused" },
        value: failedCallbackUrl(state.returnTo, {
          key: "google_error",
          value: parseOAuthCallbackErrorCode(query.error ?? "unknown"),
        }),
      };
    }

    let tokens: GoogleTokens;

    try {
      tokens = await steps.exchangeCode(query.code);
    } catch (err) {
      // A timeout, or a response with no refresh token. Nothing was written, so the page where
      // the repair started shows the reason, not an API error.
      logger.warn({ err }, "[google.callback] the token exchange failed");

      return {
        end: { outcome: "failed" },
        value: failedCallbackUrl(state.returnTo, {
          key: "google_error",
          value: "exchange_failed",
        }),
      };
    }

    // The repair named one account. Another account writes nothing, and the offer stays.
    if (state.expectedAccountId !== undefined && tokens.accountId !== state.expectedAccountId) {
      return {
        // Google made this grant, so its notice names this account.
        end: {
          outcome: "failed",
          account: { kind: "credential", accountId: tokens.accountId },
          accountLabel: tokens.accountEmail,
        },
        value: failedCallbackUrl(state.returnTo, { key: "google_error", value: "wrong_account" }),
      };
    }

    return {
      value: `${serverEnv().CORS_ORIGIN}${await steps.connect(state, tokens)}`,
      end: {
        outcome: "done",
        account: { kind: "credential", accountId: tokens.accountId },
        accountLabel: tokens.accountEmail,
      },
    };
  });
}

async function connectGoogleAccount(
  { userId, workflowRecovery, returnTo }: OAuthHandshakeState,
  tokens: GoogleTokens,
): Promise<string> {
  const { credentialId } = await upsertGoogleCredentialConnection({
    userId,
    accountId: tokens.accountId,
    accountEmail: tokens.accountEmail,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: tokens.expiresAt,
    scopes: tokens.scopes,
    tokenType: tokens.token_type,
    hostedDomain: tokens.hostedDomain ?? null,
  });

  // Triage a few recent messages so a new account has sorted mail at once. Idempotent.
  await bestEffort(`failed to enqueue initial-sync for ${credentialId}`, async () => {
    await ingestionQueue.add("gmail.ingest_recent", {
      credentialId,
      maxMessages: 8,
      triageInsertedDocs: true,
    });
  });

  // Without a watch, mail waits for the 5-minute poll sweep (ADR-0037).
  await bestEffort(`failed to enqueue watch install for ${credentialId}`, async () => {
    await ingestionQueue.add("gmail.watch_install", { credentialId });
  });

  // Connect the Google MCP servers on the same credential, so chat can use them (ADR-0126).
  await bestEffort(`failed to sync the Google MCP servers for ${credentialId}`, async () => {
    await syncGoogleWorkspaceConnections(userId);
  });

  await publishGoogleCallbackCompleted(userId, credentialId);

  // A user still onboarding goes back to step 2.
  const userRow = await readOnboarding(userId);

  const stillOnboarding = userRow?.onboardedAt === null;
  const connectedParam = `google_connected=${encodeURIComponent(tokens.accountEmail)}`;
  let target = stillOnboarding ? `/onboarding?step=2&${connectedParam}` : `/?${connectedParam}`;

  if (!stillOnboarding && workflowRecovery) {
    target = await resolveWorkflowRecoveryTarget({
      userId,
      workflowId: workflowRecovery.workflowId,
      revisionId: workflowRecovery.revisionId,
    });
  } else if (!stillOnboarding && returnTo !== undefined) {
    target = returnTo;
  }

  return target;
}

export const googleIntegrationRoutes = new Elysia({
  prefix: integrationRoutePrefix(PROVIDER),
  normalize: "typebox",
})
  .use(authMacro)
  .use(requireOnboarded)
  // No `requireOnboarded`: onboarding links to `/connect`.
  .guard({ auth: true }, (app) =>
    app.get(
      "/connect",
      async ({ user, query, set }) => {
        // No `?features` means the full grant (ADR-0044). `?features=` narrows a reconnect.
        let features: readonly GoogleFeature[] | undefined;

        if (query.features) {
          const parsed = query.features
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);

          const known = parsed.filter(isGoogleFeature);

          if (known.length !== parsed.length) {
            throw Errors.BadRequestError(
              `Unknown feature(s): ${parsed.filter((f) => !isGoogleFeature(f)).join(", ")}`,
            );
          }

          // `?features=,` means identity scopes only, never the full grant.
          features = known;
        }

        const hasWorkflowId = query.workflowId !== undefined;
        const hasRevisionId = query.revisionId !== undefined;

        if (hasWorkflowId !== hasRevisionId) {
          throw Errors.BadRequestError(
            "workflowId and revisionId must be provided together for workflow recovery",
          );
        }

        const workflowRecovery =
          query.workflowId && query.revisionId
            ? { workflowId: query.workflowId, revisionId: query.revisionId }
            : undefined;

        // A repair names its account: the login hint opens the consent on it, and the signed
        // state binds it, so the callback refuses another account (ADR-0138 amendment
        // 2026-12-07, decision 5).
        const state = await handshake.begin({
          userId: user.id,
          ...(workflowRecovery ? { workflowRecovery } : {}),
          ...returnToState(query.returnTo),
          ...(query.accountId === undefined ? {} : { expectedAccountId: query.accountId }),
          connectionActId: await openConnect({
            userId: user.id,
            service: credentialActService(PROVIDER),
          }),
        });

        const url = buildAuthorizeUrl({
          state,
          scopes: scopesForFeatures(features),
          loginHint: query.loginHint,
        });

        set.status = 302;
        set.headers["Location"] = url;

        return null;
      },
      {
        query: t.Object({
          features: t.Optional(t.String({ maxLength: 200 })),
          workflowId: t.Optional(t.String({ minLength: 1, maxLength: 200 })),
          revisionId: t.Optional(t.String({ minLength: 1, maxLength: 200 })),
          loginHint: t.Optional(t.String({ minLength: 1, maxLength: 320 })),
          [OAUTH_EXPECTED_ACCOUNT_PARAM]: t.Optional(t.String({ minLength: 1, maxLength: 200 })),
          ...returnToQuery,
        }),
      },
    ),
  )
  .guard({ auth: true, requireOnboarded: true }, (app) =>
    app.delete(
      "/:id",
      async ({ params, user }) => {
        try {
          await disconnectGoogleCredentialConnection({
            userId: user.id,
            credentialId: params.id,
          });
        } catch (error) {
          if (error instanceof GoogleCredentialNotFoundError) {
            throw Errors.NotFoundError("Credential not found");
          }

          throw error;
        }

        // The Google MCP servers follow the credential that remains, or disconnect (ADR-0126).
        await bestEffort(`failed to sync the Google MCP servers for ${user.id}`, async () => {
          await syncGoogleWorkspaceConnections(user.id);
        });

        return { id: params.id, ok: true };
      },
      { params: t.Object({ id: t.String() }) },
    ),
  )
  // No session here; the signed `state` proves who started the flow.
  .get(
    "/callback",
    async ({ query, set }) => {
      if (!query.state) throw Errors.BadRequestError("Missing state");

      set.status = 302;
      set.headers["Location"] = await googleCallbackLocation({ ...query, state: query.state });

      return null;
    },
    {
      query: t.Object({
        code: t.Optional(t.String()),
        state: t.Optional(t.String()),
        error: t.Optional(t.String()),
      }),
    },
  );
