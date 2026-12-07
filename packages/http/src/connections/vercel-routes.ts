import { Errors, integrationRoutePrefix, type CredentialProvider } from "@alfred/contracts";
import { parseOAuthCallbackErrorCode } from "@alfred/contracts/oauth-callback-error";
import { serverEnv } from "@alfred/env/server";
import {
  buildVercelInstallUrl,
  exchangeVercelCode,
  isVercelConfigured,
  vercelCredentialMetadata,
} from "@alfred/integrations/vercel";
import { deleteIntegrationCredential, upsertBearerCredential } from "@alfred/integrations/shared";
import { Elysia, t } from "elysia";
import { oauthHandshake } from "@alfred/assistant/connections";
import { authMacro } from "../middleware/auth";
import { requireOnboarded } from "../middleware/onboarding";
import { failedCallbackUrl, returnToQuery, returnToState, webUrl } from "./return-to";

/** Vercel install flow. The `code` becomes a non-expiring bearer token. */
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
          const deleted = await deleteIntegrationCredential({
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
        const returnTo = query.state ? (await handshake.complete(query.state)).returnTo : undefined;

        set.status = 302;
        set.headers["Location"] = failedCallbackUrl(returnTo, {
          key: "vercel_error",
          value: parseOAuthCallbackErrorCode(query.error),
        });

        return null;
      }

      if (!query.code || !query.state) throw Errors.BadRequestError("Missing code or state");

      const { userId, returnTo } = await handshake.complete(query.state);
      const tokens = await exchangeVercelCode(query.code);
      // Team and personal installs must be separate credential rows.
      const accountId = tokens.teamId ?? tokens.userId ?? tokens.installationId ?? "vercel";
      const label = tokens.teamId ? `team ${tokens.teamId}` : (tokens.userId ?? accountId);
      await upsertBearerCredential({
        userId,
        provider: PROVIDER,
        accountId,
        accountLabel: label,
        accessToken: tokens.accessToken,
        // The integrations package owns both the writer and the reader of this shape.
        metadata: vercelCredentialMetadata({
          tokens,
          configurationId: query.configurationId ?? null,
        }),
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
