import {
  eventDeliveryAccounts,
  holdsAnyScope,
  parseGmailIngestionState,
  type ConnectedAccount,
  type LoadableIntegrationSlug,
  type ProviderAvailability,
} from "@alfred/contracts";
import { db } from "@alfred/db";
import type { DbRunner } from "@alfred/db/helpers";
import {
  ingestionState,
  integrationCredentials,
  typedEventReceipts,
  type IngestionState,
  type IntegrationCredential,
  type EventReceipt,
} from "@alfred/db/schemas";
import { readGmailWatchState } from "@alfred/integrations/google";
import { and, eq, max } from "drizzle-orm";
import { GMAIL_PUSH_DELIVERY_GRACE_MS, GMAIL_SYNC_MAX_AGE_MS } from "./gmail-delivery-policy";

const GMAIL_DELIVERY = eventDeliveryAccounts("gmail");

/**
 * Delivery facts for one Gmail credential, for trigger readiness (`gmail-event-health.ts`) and the
 * Gmail status page (`connections/availability.ts`). Reachable without loading the ingestion queue.
 */
export type GmailDeliveryFacts = Pick<
  IngestionState,
  "lastSyncAt" | "lastWebhookSyncAt" | "lastFallbackInsertAt"
> & {
  /** The `history.list` cursor is seeded. */
  cursorReady: boolean;
  /** A cursor jump or gone history is not yet repaired (#560b). */
  coverageGap: boolean;
  /**
   * Last Pub/Sub push receipt (#998). Written even when the poll job is deduped, so it is the push
   * heartbeat.
   */
  lastPushDeliveredAt: EventReceipt["deliveredAt"] | null;
};

/**
 * Whether push looks stale: a fallback poll found unannounced mail later than the grace after the
 * last push (or the watch install). A quiet mailbox gives no evidence either way.
 */
export function gmailPushStaleStatus(
  byCredential: ReadonlyMap<string, GmailDeliveryFacts>,
  row: Pick<ProviderAvailability, "credentialId" | "metadata">,
  slug: LoadableIntegrationSlug,
): ConnectedAccount["pushStale"] {
  if (slug !== GMAIL_DELIVERY.integration) return null;
  const facts = byCredential.get(row.credentialId);

  if (!facts?.lastFallbackInsertAt) return null;
  const watch = readGmailWatchState(row.metadata);
  const baseline = facts.lastPushDeliveredAt ?? (watch ? new Date(watch.installedAt) : null);

  if (!baseline) return null;
  const trail = facts.lastFallbackInsertAt.getTime() - baseline.getTime();

  return trail > GMAIL_PUSH_DELIVERY_GRACE_MS
    ? {
        since: baseline.toISOString(),
        baseline: facts.lastPushDeliveredAt ? "push-received" : "watch-installed",
      }
    : null;
}

/**
 * Delivery facts per credential for one user. A credential with no `ingestion_state` row is absent.
 */
export async function readGmailDeliveryFacts(
  userId: string,
): Promise<ReadonlyMap<string, GmailDeliveryFacts>> {
  const [cursors, pushes] = await Promise.all([
    db()
      .select({
        credentialId: ingestionState.credentialId,
        state: ingestionState.state,
        lastSyncAt: ingestionState.lastSyncAt,
        lastWebhookSyncAt: ingestionState.lastWebhookSyncAt,
        lastFallbackInsertAt: ingestionState.lastFallbackInsertAt,
      })
      .from(ingestionState)
      .where(
        and(
          eq(ingestionState.userId, userId),
          eq(ingestionState.provider, GMAIL_DELIVERY.provider),
          eq(ingestionState.stream, "messages"),
        ),
      ),
    db()
      .select({
        credentialId: typedEventReceipts.credentialId,
        lastPushDeliveredAt: max(typedEventReceipts.deliveredAt),
      })
      .from(typedEventReceipts)
      .where(
        and(
          eq(typedEventReceipts.userId, userId),
          eq(typedEventReceipts.provider, GMAIL_DELIVERY.provider),
        ),
      )
      .groupBy(typedEventReceipts.credentialId),
  ]);

  const pushByCredential = new Map(
    pushes.map((row) => [row.credentialId, row.lastPushDeliveredAt] as const),
  );

  return new Map(
    cursors.map((row): [string, GmailDeliveryFacts] => {
      const state = parseGmailIngestionState(row.state);

      return [
        row.credentialId,
        {
          cursorReady: Boolean(state.historyId),
          coverageGap: state.coverageGap === true,
          lastSyncAt: row.lastSyncAt,
          lastWebhookSyncAt: row.lastWebhookSyncAt,
          lastFallbackInsertAt: row.lastFallbackInsertAt,
          lastPushDeliveredAt: pushByCredential.get(row.credentialId) ?? null,
        },
      ];
    }),
  );
}

/** Why one Gmail credential cannot prove sight of its mail since the asked instant. */
export type GmailMailSightGap =
  /** The credential is not active, so nothing syncs its mail. */
  | "inactive"
  /** No `ingestion_state` row: no cursor, so no mail of it is proven stored. */
  | "no-ingestion-state"
  /** A recorded gap is open (#560b). */
  | "coverage-gap"
  /** No complete listing or cursor seed reaches back to the asked instant since the last break. */
  | "short-coverage"
  /** The last sync is older than three sweeps, so recent mail may be unread. */
  | "stale-sync";

/** Sight of one Gmail credential's mail since the asked instant: a fact, not a verdict. */
export type GmailMailSight =
  | {
      readonly sighted: true;
      /** Every message dated at or after this instant is stored. At or before the asked one. */
      readonly coverageSince: Date;
      readonly lastSyncAt: Date;
    }
  | { readonly sighted: false; readonly gap: GmailMailSightGap };

/**
 * Per Gmail credential of the user: is every message dated at or after `since` proven stored?
 * A Gmail credential is a `google` row that holds a Gmail read scope or has a Gmail cursor, in
 * any status, so a blind mailbox is in the map as unsighted and never absent from it. Pass the
 * caller's transaction as `runner` to read in its snapshot. The caller decides the verdict; an
 * empty map means the user has no Gmail credential.
 */
export async function readGmailMailSight(args: {
  userId: string;
  since: Date;
  now?: Date | undefined;
  runner?: DbRunner | undefined;
}): Promise<ReadonlyMap<string, GmailMailSight>> {
  const runner = args.runner ?? db();
  const now = args.now ?? new Date();

  const rows = await runner
    .select({
      credentialId: integrationCredentials.id,
      status: integrationCredentials.status,
      scopes: integrationCredentials.scopes,
      cursorId: ingestionState.id,
      state: ingestionState.state,
      lastSyncAt: ingestionState.lastSyncAt,
      coverageSince: ingestionState.coverageSince,
    })
    .from(integrationCredentials)
    .leftJoin(
      ingestionState,
      and(
        eq(ingestionState.credentialId, integrationCredentials.id),
        eq(ingestionState.provider, GMAIL_DELIVERY.provider),
        eq(ingestionState.stream, "messages"),
      ),
    )
    .where(
      and(
        eq(integrationCredentials.userId, args.userId),
        eq(integrationCredentials.provider, GMAIL_DELIVERY.provider),
      ),
    );

  const spec = GMAIL_DELIVERY.credential;
  const out = new Map<string, GmailMailSight>();

  for (const row of rows) {
    const gmailGrant = spec.shape !== "google_oauth" || holdsAnyScope(row.scopes, spec.anyOfScopes);

    if (!gmailGrant && row.cursorId === null) continue;

    out.set(row.credentialId, gmailMailSightOf(row, args.since, now));
  }

  return out;
}

function gmailMailSightOf(
  row: Pick<IntegrationCredential, "status"> &
    Pick<IngestionState, "state" | "lastSyncAt" | "coverageSince"> & {
      /** The joined `ingestion_state` id; null when the credential has no row. */
      cursorId: string | null;
    },
  since: Date,
  now: Date,
): GmailMailSight {
  if (row.status !== "active") return { sighted: false, gap: "inactive" };

  if (row.cursorId === null) return { sighted: false, gap: "no-ingestion-state" };

  if (parseGmailIngestionState(row.state).coverageGap === true) {
    return { sighted: false, gap: "coverage-gap" };
  }

  if (row.coverageSince === null || row.coverageSince.getTime() > since.getTime()) {
    return { sighted: false, gap: "short-coverage" };
  }

  if (row.lastSyncAt === null || now.getTime() - row.lastSyncAt.getTime() > GMAIL_SYNC_MAX_AGE_MS) {
    return { sighted: false, gap: "stale-sync" };
  }

  return { sighted: true, coverageSince: row.coverageSince, lastSyncAt: row.lastSyncAt };
}
