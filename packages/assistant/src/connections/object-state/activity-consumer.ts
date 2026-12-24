import {
  INBOUND_EVENT_SOURCES,
  type InboundEventSource,
  isEventTypeForSource,
  isRawEventType,
  sourceIdentitySchema,
} from "@alfred/contracts";
import { db } from "@alfred/db";
import { documents, typedEventReceipts } from "@alfred/db/schemas";
import { and, eq } from "drizzle-orm";
import { receiptDocumentJoin } from "../ingestion/receipt-document";
import { receiptDeliveryInstant } from "./delivery-instant";
import { parseReceiptEvent } from "./events";
import { objectStateStore } from "./store";
import { isInboundDomainEvent, type TriggerConsumer } from "@alfred/assistant/triggers";

/**
 * The object-state fold: one trigger consumer per inbound source (ADR-0047, ADR-0062, ADR-0097).
 * Reads the receipt's body back from its document by receipt id, parses it once into its
 * provider's event, and runs that reducer.
 * Vercel deploys arrive as GitHub `repository_dispatch`, so the GitHub consumer folds them too.
 * `propagate`: a fold failure fails `ingress.deliver` and the queue retries. Reducers are
 * idempotent, so a retry cannot regress state. Raw events have no reducer and return early.
 */
export function objectStateFoldConsumers(): TriggerConsumer[] {
  return INBOUND_EVENT_SOURCES.map((source) => objectStateFoldConsumer(source));
}

function objectStateFoldConsumer<S extends InboundEventSource>(source: S): TriggerConsumer {
  // The verified inbound source is the connection that wrote each fact of this consumer, also for a
  // relayed event: a Vercel `repository_dispatch` arrives through GitHub, so it names `github`.
  const factSource = sourceIdentitySchema.safeParse({ kind: "integration", slug: source });

  return {
    // Docs cite `github-activity-fold`, so the name pattern stays.
    name: `${source}-activity-fold`,
    mode: "propagate",
    async accept(event) {
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- GitHub is the only inbound source today, so the types match; each consumer still owns one source, and a second source makes this filter load-bearing.
      if (!isInboundDomainEvent(event) || event.source !== source || isRawEventType(event.type)) {
        return;
      }

      // `domainEventSchema` already refuses a type of another source; this only narrows.
      if (!isEventTypeForSource(source, event.type)) return;
      const { receiptId } = event.payload;

      // The body is in the receipt's document, the one stored copy (stores.md). The receive path
      // writes the document in the receipt's transaction, so a receipt with no document breaks
      // that rule. Left join, so that case is told apart from a receipt that is gone.
      const [receipt] = await db()
        .select({
          documentId: documents.id,
          body: documents.raw,
          // Not the raw column: a JS `Date` drops the microseconds the store orders on (#1200).
          deliveredAt: receiptDeliveryInstant(),
          // The account that received the delivery. The receive path writes it on the document, and
          // it survives a Disconnect, so a replay from stored receipts still names it.
          accountId: documents.accountId,
        })
        .from(typedEventReceipts)
        .leftJoin(documents, receiptDocumentJoin(typedEventReceipts))
        .where(
          and(eq(typedEventReceipts.id, receiptId), eq(typedEventReceipts.userId, event.userId)),
        )
        .limit(1);

      // A user wipe deleted it. Nothing to fold.
      if (!receipt) return;

      // Throw, so the job fails and the receipt reads `failed`: a body was not stored.
      if (receipt.documentId === null) {
        throw new Error(`receipt ${receiptId} has no document, so its body is missing`);
      }

      // A type that folds nothing, or a body that is not an object. A retry would not change it.
      const parsed = parseReceiptEvent(source, event.type, receipt.body);

      if (!parsed) return;

      // Throw, so the receipt reads `failed`: a fact with no source must not set a state.
      if (!factSource.success) {
        throw new Error(
          `inbound source ${source} is not a registry slug, so its fact has no source`,
        );
      }

      // Throw, so the receipt reads `failed`: each fact names its account (ADR-0141 decision 1).
      // The receive path always writes it, so a document with no account is broken.
      if (receipt.accountId === null) {
        throw new Error(
          `receipt ${receiptId} has a document with no account, so its fact has none`,
        );
      }

      await objectStateStore.applyEvent({
        userId: event.userId,
        event: parsed,
        source: factSource.data,
        account: { kind: "credential", accountId: receipt.accountId },
        evidence: { kind: "event_receipt", receiptId, documentId: receipt.documentId },
        deliveredAt: receipt.deliveredAt,
      });
    },
  };
}
