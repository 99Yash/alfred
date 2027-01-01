import {
  credentialActService,
  Errors,
  integrationRoutePrefix,
  type CredentialProvider,
} from "@alfred/contracts";
import { parseOAuthCallbackErrorCode } from "@alfred/contracts/oauth-callback-error";
import { serverEnv } from "@alfred/env/server";
import {
  buildVercelInstallUrl,
  exchangeVercelCode,
  isVercelConfigured,
  vercelCredentialMetadata,
} from "@alfred/integrations/vercel";
import { upsertBearerCredential } from "@alfred/integrations/shared";
import { Elysia, t } from "elysia";
import {
  disconnectIntegrationCredential,
  oauthHandshake,
  openConnect,
  settleConnect,
} from "@alfred/assistant/connections";
import { authMacro } from "../middleware/auth";
import { requireOnboarded } from "../middleware/onboarding";
import { failedCallbackUrl, returnToQuery, returnToState, webUrl } from "./return-to";

/** Vercel install flow. The `code` becomes the stored token, and API calls ask for short-lived ones. */
const PROVIDER = "vercel" satisfies CredentialProvider;

const handshake = oauthHandshake(PROVIDER);

export const vercelIntegrationRoutes = new Elysia({
  prefix: integrationRoutePrefix(PROVIDER),
  normalize: "typebox",
})
  .use(authMacro)
  .use(requireOnboarded)
  .guard({ auth: true, requireOnboarded: true }, (app) =>
    app
      .get(
        "/connect",
        async ({ user, query, set }) => {
          if (!isVercelConfigured()) {
            throw Errors.ServiceUnavailableError("Vercel integration is not configured");
          }

          const state = await handshake.begin({
            userId: user.id,
            ...returnToState(query.returnTo),
            connectionActId: await openConnect({
              userId: user.id,
              service: credentialActService(PROVIDER),
            }),
          });

          set.status = 302;
          set.headers["Location"] = buildVercelInstallUrl(state);

          return null;
        },
        { query: t.Object(returnToQuery) },
      )
      .delete(
        "/:id",
        async ({ params, user }) => {
          const deleted = await disconnectIntegrationCredential({
            userId: user.id,
            provider: PROVIDER,
            id: params.id,
          });

          if (!deleted) throw Errors.NotFoundError("Credential not found");

          return { id: deleted.id, ok: true };
        },
        { params: t.Object({ id: t.String() }) },
      ),
  )
  .get(
    "/callback",
    async ({ query, set }) => {
      const origin = serverEnv().CORS_ORIGIN;

      if (query.error) {
        // A refusal spends the state too, and ends where the repair started.
        const state = query.state ? await handshake.complete(query.state) : undefined;
        const returnTo = state?.returnTo;

        if (state) {
          await settleConnect({ id: state.connectionActId, userId: state.userId }, async () => ({
            end: { outcome: "refused" },
            value: null,
          }));
        }

        set.status = 302;
        set.headers["Location"] = failedCallbackUrl(returnTo, {
          key: "vercel_error",
          value: parseOAuthCallbackErrorCode(query.error),
        });

        return null;
      }

      if (!query.code || !query.state) throw Errors.BadRequestError("Missing code or state");

      const { code } = query;
      const { userId, returnTo, connectionActId } = await handshake.complete(query.state);

      const label = await settleConnect({ id: connectionActId, userId }, async () => {
        const tokens = await exchangeVercelCode(code);
        // Team and personal installs must be separate credential rows.
        const accountId = tokens.teamId ?? tokens.userId ?? tokens.installationId ?? "vercel";
        const accountLabel = tokens.teamId ? `team ${tokens.teamId}` : (tokens.userId ?? accountId);
        await upsertBearerCredential({
          userId,
          provider: PROVIDER,
          accountId,
          accountLabel,
          accessToken: tokens.accessToken,
          expiresAt: tokens.expiresAt,
          // The integrations package owns both the writer and the reader of this shape.
          metadata: vercelCredentialMetadata({
            tokens,
            configurationId: query.configurationId ?? null,
          }),
        });

        return {
          end: { outcome: "done", account: { kind: "credential", accountId }, accountLabel },
          value: accountLabel,
        };
      });

      set.status = 302;
      set.headers["Location"] =
        returnTo === undefined
          ? `${origin}/integrations?vercel_connected=${encodeURIComponent(label)}`
          : webUrl(returnTo);

      return null;
    },
    {
      query: t.Object({
        code: t.Optional(t.String()),
        state: t.Optional(t.String()),
        configurationId: t.Optional(t.String()),
        teamId: t.Optional(t.String()),
        error: t.Optional(t.String()),
      }),
    },
  );
