import {
  checkRepairs,
  readIntegrationStatus,
  readRawReceiptInventory,
} from "@alfred/assistant/connections";
import { riskTierCountsForIntegration } from "@alfred/assistant/tool-runtime";
import {
  Errors,
  isInboundEventSource,
  LOADABLE_INTEGRATION_SLUGS,
  type RiskTierCounts,
} from "@alfred/contracts";
import { repairCheckRequestSchema, type RepairCheckResponse } from "@alfred/contracts/app-errors";
import { Elysia, t } from "elysia";
import { authMacro } from "./middleware/auth";

/**
 * Catalog-wide reads for the integrations UI (ADR-0093, ADR-0097).
 * `raw-kinds/:slug` uses a static first segment so it cannot shadow a provider's routes.
 * No `requireOnboarded`: onboarding step 2 reads the status before `onboarded_at` is set.
 */
export const integrationsRoutes = new Elysia({
  prefix: "/api/integrations",
  normalize: "typebox",
})
  .use(authMacro)
  .guard({ auth: true }, (app) =>
    app
      .get("/", ({ user }) => readIntegrationStatus(user.id))
      // The chat asks the credential owner whether each repair offer is done (ADR-0138
      // amendment 2026-12-07, decision 1). A POST, because the body lists the targets.
      .post(
        "/repairs/check",
        async ({ user, body }): Promise<RepairCheckResponse> => ({
          states: await checkRepairs(user.id, body.items),
        }),
        { body: repairCheckRequestSchema },
      )
      .get("/tool-tiers", () => {
        const tiers: Record<string, RiskTierCounts> = {};

        for (const slug of LOADABLE_INTEGRATION_SLUGS) {
          tiers[slug] = riskTierCountsForIntegration(slug);
        }

        return { tiers };
      })
      .get(
        "/raw-kinds/:slug",
        ({ user, params }) => {
          // Only an inbound event source stores raw receipts. The web sends one (`useRawReceiptKinds`).
          if (!isInboundEventSource(params.slug))
            throw Errors.NotFoundError("Unknown event source");

          return readRawReceiptInventory(user.id, params.slug);
        },
        { params: t.Object({ slug: t.String({ minLength: 1 }) }) },
      ),
  );
