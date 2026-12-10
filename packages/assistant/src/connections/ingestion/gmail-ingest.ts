import {
  buildGmailDocumentContent,
  gmailDocumentMetadataSchema,
  isHttpError,
  isSentGmailMetadata,
  parseGmailDocumentMetadata,
  parseGmailIngestionState,
  mapConcurrent,
  type GmailIngestionStateInput,
} from "@alfred/contracts";
import { indexDocument } from "@alfred/corpus";
import { db } from "@alfred/db";
import { sha256Hex } from "@alfred/db/hash";
import { documents, ingestionState, integrationCredentials } from "@alfred/db/schemas";
import { gmailMailboxWritesEnabled } from "@alfred/env/server";
import {
  extractMessageContent,
  gmailMailbox,
  isHistoryGoneError,
  isSelfAuthored,
  labelSelfAuthoredMail,
  type GmailHistoryEntry,
  type GmailMailbox,
  type GmailMessage,
  type GmailWatchState,
} from "@alfred/integrations/google";
import { installGmailWatch } from "@alfred/integrations/google/internal";
import { and, eq, gt, inArray, max, sql } from "drizzle-orm";
import {
  hasIngestableAttachments,
  ingestGmailMediaAttachments,
  setMediaPending,
  ZERO_MEDIA_TALLY,
  type GmailMediaIngestDeps,
  type GmailMediaIngestResult,
} from "./gmail-media";
import { observeDocumentAskCarrier } from "../document-asks";
import { logger } from "@alfred/logging";
import type { JobInput } from "@alfred/assistant/queue-jobs";
import { GMAIL_RECENT_PUSH_WINDOW_MS, type GmailPollHistoryReason } from "./gmail-delivery-policy";
import {
  GMAIL_LABEL_CORRECTIONS_MAX_THREADS,
  type GmailLabelChange,
  type GmailLabelCorrectionsRequest,
} from "./gmail-triage";
import type { ingestionQueue } from "./queue";

/**
 * Gmail ingestion: writes `documents` and `ingestion_state` and indexes the corpus. The provider
 * package (`@alfred/integrations/google`) keeps only fetch, OAuth, watch and label primitives.
 */

/**
 * Schedules one `gmail.media_ingest` job per message (ADR-0091 amendment). Poll paths never parse
 * attachments inline: that could hold the poll for minutes.
 */
type ScheduleGmailMediaIngest = (
  args: JobInput<typeof ingestionQueue, "gmail.media_ingest">,
) => Promise<void>;

export interface IngestRecentArgs {
  credentialId: string;
  /** Default: last 30 days. Overridable for smoke tests. */
  query?: string | undefined;
  /** Soft cap on the number of messages to ingest in this run. */
  maxMessages?: number | undefined;
  /** Page size for `messages.list` calls. Gmail caps at 500. */
  pageSize?: number | undefined;
  /**
   * Advance the history cursor. Set false for filtered backfills: a partial query must not claim
   * the whole mailbox was scanned.
   */
  updateCursor?: boolean | undefined;
  /**
   * Set when this ingest repairs a recorded coverage gap (#560b). A complete read closes the gap
   * on its own (see `upsertIngestionState`); a read cut at the cap or with a failed message keeps
   * the gap open.
   */
  coverageGap?: boolean | undefined;
  /** Deferred attachment ingest sink. Production wires `enqueueGmailMediaIngest`. */
  scheduleMediaIngest?: ScheduleGmailMediaIngest | undefined;
}

export interface IngestRecentResult {
  fetched: number;
  inserted: number;
  skipped: number;
  /** Self-authored mail dropped before it became a document (#211). */
  ignored: number;
  errors: number;
  /** New chunk rows written across freshly inserted documents. */
  chunksWritten: number;
  /** Inserted documents whose embed step failed (the doc row still landed). */
  embedFailures: number;
  /** Highest `historyId` seen; seeds delta polling. */
  highWaterHistoryId: string | null;
  /** Freshly inserted document ids. */
  insertedDocumentIds: string[];
  /** Always `[]`: this path embeds every insert inline. */
  unembeddedDocumentIds: string[];
  /** Inserted ids to triage. Sent mail is embedded but never triaged (ADR-0051 #7). */
  triageDocumentIds: string[];
  /** Inserted `SENT` docs. Never triaged, but they re-evaluate the thread tag on a reply (#282). */
  sentDocumentIds: string[];
  /** Threads with a fresh insert, reconciled against live Gmail to drop dead message ids (#279). */
  touchedThreadIds: string[];
  /** Owner of the credential. */
  userId: string;
}

const DEFAULT_QUERY = "newer_than:30d";

/** A whole-mailbox window query. Any other term filters the mailbox, so it proves no sight. */
const WHOLE_MAILBOX_WINDOW_RE = /^newer_than:(\d+)d$/;

/**
 * Gmail does not document where the `newer_than:<n>d` edge falls (time zone, day rounding), so
 * the proven window starts one day later than the query asks.
 */
const WINDOW_EDGE_MARGIN_MS = 24 * 60 * 60 * 1000;

/**
 * The start of the mail a complete listing of `query` proves stored, or null when the query is
 * not a whole-mailbox window.
 */
function listingWindowStart(query: string, listedAt: Date): Date | null {
  const days = Number(WHOLE_MAILBOX_WINDOW_RE.exec(query.trim())?.[1]);

  if (!Number.isInteger(days) || days < 1) return null;

  return new Date(listedAt.getTime() - days * 24 * 60 * 60 * 1000 + WINDOW_EDGE_MARGIN_MS);
}

export async function ingestRecentGmail(args: IngestRecentArgs): Promise<IngestRecentResult> {
  const cred = await loadCredentialOrThrow(args.credentialId);
  const mailbox = gmailMailbox({ credentialId: args.credentialId });

  const query = args.query ?? DEFAULT_QUERY;
  const cap = args.maxMessages ?? 500;
  const pageSize = args.pageSize ?? 100;

  // The listing clock: mail of the window that exists at this instant is in the listing.
  const listedAt = new Date();
  const refs: { id: string; threadId: string }[] = [];
  let pageToken: string | undefined;
  // The listing reached its last page. A listing cut at the cap leaves older mail unread.
  let listExhausted = false;

  while (refs.length < cap) {
    const page = await mailbox.listMessages({
      q: query,
      maxResults: Math.min(pageSize, cap - refs.length),
      pageToken,
    });

    refs.push(...page.messages);

    if (!page.nextPageToken) {
      listExhausted = true;
      break;
    }

    pageToken = page.nextPageToken;
  }

  let inserted = 0;
  let skipped = 0;
  let ignored = 0;
  let errors = 0;
  let chunksWritten = 0;
  let embedFailures = 0;
  let highWaterHistoryId: string | null = null;
  const insertedDocumentIds: string[] = [];
  const triageDocumentIds: string[] = [];
  const sentDocumentIds: string[] = [];
  const touchedThreadIds = new Set<string>();

  for (const ref of refs) {
    try {
      const message = await mailbox.getMessage({ id: ref.id, format: "full" });
      const result = await persistMessage(cred, message);

      if (result.outcome === "inserted") {
        inserted++;
        insertedDocumentIds.push(result.documentId);

        if (result.isSent) sentDocumentIds.push(result.documentId);
        else triageDocumentIds.push(result.documentId);

        if (message.threadId) touchedThreadIds.add(message.threadId);

        // Embed failures do not bubble. `gmail.embed_sweep` retries them.
        try {
          const embedResult = await indexDocument({ documentId: result.documentId });
          chunksWritten += embedResult.chunksWritten;
        } catch (err) {
          embedFailures++;
          logger.warn({ err }, `[gmail.ingestor] embed failed for doc=${result.documentId}`);
        }
      } else if (result.outcome === "ignored") {
        ignored++;
      } else {
        skipped++;
      }

      await scheduleMediaAttachmentsAfterPersist({
        cred,
        message,
        persistResult: result,
        schedule: args.scheduleMediaIngest,
        logId: ref.id,
      });

      if (message.historyId) {
        if (!highWaterHistoryId || compareHistoryIds(message.historyId, highWaterHistoryId) > 0) {
          highWaterHistoryId = message.historyId;
        }
      }
    } catch (err) {
      errors++;
      logger.warn({ err }, `[gmail.ingestor] failed message=${ref.id}`);
    }
  }

  if (args.updateCursor !== false) {
    // Sight is proven only by a whole-mailbox window that was read to its last page with no
    // failed message. A listing cut at the cap, or one failed fetch, proves nothing.
    const windowStart = listingWindowStart(query, listedAt);
    const complete = listExhausted && errors === 0 && windowStart !== null;

    await upsertIngestionState({
      credentialId: cred.credentialId,
      userId: cred.userId,
      historyId: highWaterHistoryId,
      fullSync: true,
      ...(complete ? { completeListing: { since: windowStart, listedAt } } : {}),
      ...(args.coverageGap && !complete ? { coverageGap: true } : {}),
    });
  }

  return {
    fetched: refs.length,
    inserted,
    skipped,
    ignored,
    errors,
    chunksWritten,
    embedFailures,
    highWaterHistoryId,
    insertedDocumentIds,
    unembeddedDocumentIds: [],
    triageDocumentIds,
    sentDocumentIds,
    touchedThreadIds: Array.from(touchedThreadIds),
    userId: cred.userId,
  };
}

interface CredentialContext {
  credentialId: string;
  userId: string;
  accountId: string;
}

async function loadCredentialOrThrow(credentialId: string): Promise<CredentialContext> {
  const { integrationCredentials } = await import("@alfred/db/schemas");

  const rows = await db()
    .select({
      id: integrationCredentials.id,
      userId: integrationCredentials.userId,
      accountId: integrationCredentials.accountId,
      provider: integrationCredentials.provider,
    })
    .from(integrationCredentials)
    .where(eq(integrationCredentials.id, credentialId));

  const row = rows[0];

  if (!row) throw new Error(`[gmail.ingestor] credential not found: ${credentialId}`);

  if (row.provider !== "google") {
    throw new Error(`[gmail.ingestor] credential provider must be google, got ${row.provider}`);
  }

  return { credentialId: row.id, userId: row.userId, accountId: row.accountId };
}

type PersistMessageResult =
  | {
      outcome: "inserted" | "skipped";
      documentId: string;
      /**
       * Mail the user sent. Embedded for recall, but kept out of triage and sender priors (ADR-0051
       * #7).
       */
      isSent: boolean;
    }
  // Self-authored mail, dropped before it becomes a document (#211). Callers treat it like
  // `skipped`.
  | { outcome: "ignored" };

/** Gmail `internalDate` (epoch ms as a string) to a Date, or null. */
function internalDateToDate(internalDate: string | undefined): Date | null {
  if (!internalDate) return null;
  const ms = Number(internalDate);

  if (!Number.isFinite(ms)) return null;

  return new Date(ms);
}

async function persistMessage(
  cred: CredentialContext,
  message: GmailMessage,
): Promise<PersistMessageResult> {
  const { userId, accountId } = cred;
  const extracted = extractMessageContent(message);

  // Drop Alfred's own outbound mail (#211), but label it so it stays findable in Gmail (#285).
  if (isSelfAuthored(extracted.from)) {
    // Best-effort: a label failure must never block the drop.
    if (gmailMailboxWritesEnabled()) {
      try {
        await labelSelfAuthoredMail({
          credentialId: cred.credentialId,
          messageId: message.id,
          currentLabelIds: message.labelIds ?? undefined,
        });
      } catch (err) {
        logger.warn(
          { err },
          `[gmail.ingestor] failed to label self-authored message=${message.id}`,
        );
      }
    }

    return { outcome: "ignored" };
  }

  const content = buildGmailDocumentContent({
    from: extracted.from,
    to: extracted.to,
    cc: extracted.cc,
    subject: extracted.subject,
    date: extracted.date,
    body: extracted.body,
  });

  const contentHash = sha256Hex(content);
  const labelIds = message.labelIds ?? [];
  const isSent = labelIds.includes("SENT");

  // Idempotent re-ingest: first-seen wins, so a later subject or body change is not applied.
  const inserted = await db()
    .insert(documents)
    .values({
      userId,
      source: "gmail",
      sourceId: message.id,
      sourceThreadId: message.threadId,
      accountId,
      title: extracted.subject,
      content,
      contentHash,
      raw: message,
      authoredAt: extracted.date ?? internalDateToDate(message.internalDate),
      metadata: gmailDocumentMetadataSchema.parse({
        from: extracted.from,
        to: extracted.to,
        cc: extracted.cc,
        labelIds,
        isSent,
        internalDate: message.internalDate,
        historyId: message.historyId,
        sizeEstimate: message.sizeEstimate,
        snippet: message.snippet,
      }),
    })
    .onConflictDoNothing({
      target: [documents.userId, documents.source, documents.sourceId],
    })
    .returning({ id: documents.id });

  if (inserted[0]) {
    return { outcome: "inserted", documentId: inserted[0].id, isSent };
  }

  // Return the existing id so callers can still address the doc. Fail loudly if it vanished.
  const existing = await db()
    .select({ id: documents.id })
    .from(documents)
    .where(
      and(
        eq(documents.userId, userId),
        eq(documents.source, "gmail"),
        eq(documents.sourceId, message.id),
      ),
    );

  const existingId = existing[0]?.id;

  if (!existingId) {
    throw new Error(
      `[gmail.ingestor] insert hit conflict but no existing document found for ` +
        `user=${userId} sourceId=${message.id}`,
    );
  }

  return { outcome: "skipped", documentId: existingId, isSent };
}

/** Schedule attachment ingest after persist. Skips ignored and attachment-free messages. */
async function scheduleMediaAttachmentsAfterPersist(args: {
  cred: CredentialContext;
  message: GmailMessage;
  persistResult: PersistMessageResult;
  schedule?: ScheduleGmailMediaIngest | undefined;
  logId: string;
}): Promise<void> {
  if (args.persistResult.outcome !== "inserted") return;

  if (!hasIngestableAttachments(args.message)) return;
  await scheduleGmailMediaIngestBestEffort({
    credentialId: args.cred.credentialId,
    messageId: args.message.id,
    documentId: args.persistResult.documentId,
    schedule: args.schedule,
    logId: args.logId,
  });
}

/**
 * Set `mediaPending` first, then enqueue. The flag stays until a clean `gmail.media_ingest` run, so
 * the next poll re-schedules a lost or failed job.
 */
async function scheduleGmailMediaIngestBestEffort(args: {
  credentialId: string;
  messageId: string;
  documentId: string;
  schedule: ScheduleGmailMediaIngest | undefined;
  logId: string;
}): Promise<void> {
  if (!args.schedule) {
    logger.warn(
      `[gmail.ingestor] no media scheduler wired; attachment ingest deferred for message=${args.logId}`,
    );

    return;
  }

  try {
    await setMediaPending(args.documentId, true);
    await args.schedule({
      credentialId: args.credentialId,
      messageId: args.messageId,
      documentId: args.documentId,
    });
  } catch (err) {
    logger.warn({ err }, `[gmail.ingestor] attachment schedule failed for message=${args.logId}`);
  }
}

/**
 * Run a `gmail.media_ingest` job. Fetches the message fresh and re-checks self-authorship. Clears
 * `mediaPending` on a clean pass and keeps it on any error. Embed failures are left to
 * `gmail.embed_sweep`.
 */
export async function runGmailMediaIngest(args: {
  credentialId: string;
  messageId: string;
  documentId: string;
  /** Test seam. */
  deps?: RunGmailMediaIngestDeps | undefined;
}): Promise<GmailMediaIngestResult> {
  const mailbox = args.deps?.mailbox ?? gmailMailbox({ credentialId: args.credentialId });
  const cred = await loadCredentialOrThrow(args.credentialId);
  const message = await mailbox.getMessage({ id: args.messageId, format: "full" });
  const extracted = extractMessageContent(message);

  if (isSelfAuthored(extracted.from)) return { ...ZERO_MEDIA_TALLY, documentIds: [] };

  const result = await ingestGmailMediaAttachments({
    userId: cred.userId,
    accountId: cred.accountId,
    message,
    mailbox,
    authoredAt: internalDateToDate(message.internalDate),
    ...(args.deps?.media ? { deps: args.deps.media } : {}),
  });

  // Clear the flag before observing, so a sibling media job can make the final observation.
  await setMediaPending(args.documentId, result.errors > 0);

  try {
    // The reducer reads everything it needs from the persisted rows.
    await observeDocumentAskCarrier({
      userId: cred.userId,
      carrier: { accountId: cred.accountId, messageId: message.id },
      observedAt: new Date(),
    });
  } catch (err) {
    // Set the flag back so the replay waits on it. The job retries, and if its budget ends the
    // reconciler re-runs the thread after the barrier closes.
    await setMediaPending(args.documentId, true);
    throw err;
  }

  if (result.errors > 0 || result.embedFailures > 0) {
    logger.warn(
      `[gmail.media] job mediaErrors=${result.errors} mediaEmbedFailures=${result.embedFailures} ` +
        `for message=${args.messageId}`,
    );
  }

  return result;
}

export interface RunGmailMediaIngestDeps {
  mailbox?: Pick<GmailMailbox, "getMessage" | "getAttachment"> | undefined;
  media?: GmailMediaIngestDeps | undefined;
}

/** Compare Gmail history ids, which are integer strings. */
function compareHistoryIds(a: string, b: string): number {
  // BigInt, because large ids lose precision as doubles.
  try {
    const ba = BigInt(a);
    const bb = BigInt(b);

    return ba < bb ? -1 : ba > bb ? 1 : 0;
  } catch {
    return a.localeCompare(b);
  }
}

/**
 * A message fetch that a later run can still complete. A 404 means the message was deleted after
 * its add record, and a per-input status fails the same way on every run, so neither may pin the
 * cursor. Everything else (429, 5xx, a network or DB fault) can clear.
 */
function isRetryableMessageFailure(err: unknown): boolean {
  if (!isHttpError(err)) return true;

  return err.status !== 404 && !err.perInputPermanent;
}

/**
 * The cursor that keeps the add record at `failedHistoryId` in the next `history.list` window:
 * its predecessor, never below where this run started and never past where it read to.
 */
function holdCursorBefore(failedHistoryId: string, cursorBefore: string, latest: string): string {
  let predecessor: string;

  try {
    predecessor = (BigInt(failedHistoryId) - 1n).toString();
  } catch {
    return cursorBefore;
  }

  if (compareHistoryIds(predecessor, cursorBefore) < 0) return cursorBefore;

  return compareHistoryIds(predecessor, latest) > 0 ? latest : predecessor;
}

interface UpsertIngestionStateArgs {
  credentialId: string;
  userId: string;
  historyId: string | null;
  fullSync: boolean;
  /**
   * Coverage gap detected: history gone or cursor jump (#560b). Also clears `coverage_since`
   * and stamps `coverage_broken_at`, because the lost mail can be of any date.
   */
  coverageGap?: boolean;
  /**
   * A whole-mailbox listing, started at `listedAt`, stored every message dated at or after
   * `since`. When no break was recorded after `listedAt`, it closes the gap flag and moves
   * `coverage_since` back to `since`.
   */
  completeListing?: { since: Date; listedAt: Date } | undefined;
  /**
   * Start of a fallback poll that inserted an unannounced message. Completion latency must not move
   * it.
   */
  fallbackInsertAt?: Date | undefined;
  /** The webhook pass finished with no message errors. */
  webhookSyncCompleted?: boolean | undefined;
}

async function upsertIngestionState(args: UpsertIngestionStateArgs): Promise<void> {
  const now = new Date();
  const fallbackInsertAt = args.fallbackInsertAt ?? null;
  const newId = args.historyId; // string | null — drizzle binds null as SQL NULL
  // `coverageGap` clears when the cursor advances.
  const coverageGapValue = args.coverageGap ?? false;
  const listing = args.completeListing ?? null;

  // The listing proves sight only when no break was recorded after it started: mail of a later
  // break can postdate the listing, and only the history chain would carry it.
  const listingHolds = listing
    ? sql`(${ingestionState.coverageBrokenAt} IS NULL OR ${ingestionState.coverageBrokenAt} <= ${listing.listedAt}::timestamptz)`
    : sql`false`;

  await db()
    .insert(ingestionState)
    .values({
      credentialId: args.credentialId,
      userId: args.userId,
      provider: "google",
      stream: "messages",
      state: {
        historyId: args.historyId,
        ...(args.coverageGap ? { coverageGap: true } : {}),
      } satisfies GmailIngestionStateInput,
      lastSyncAt: now,
      lastWebhookSyncAt: args.webhookSyncCompleted ? now : null,
      lastFullSyncAt: args.fullSync ? now : null,
      lastFallbackInsertAt: fallbackInsertAt,
      coverageSince: coverageGapValue ? null : (listing?.since ?? null),
      coverageBrokenAt: coverageGapValue ? now : null,
    })
    .onConflictDoUpdate({
      target: [ingestionState.credentialId, ingestionState.stream],
      set: {
        // Compare-and-advance in SQL (ADR-0037): `pollGmailRecent` and `pollGmailHistory` race, so
        // the cursor only moves to a strictly higher id and never rolls back. `lastSyncAt` still
        // updates, so the credential reads as fresh.
        state: sql`
          jsonb_set(
            CASE
              WHEN ${coverageGapValue}::boolean = true
                THEN jsonb_set(
                  CASE
                    WHEN ${newId}::text IS NOT NULL
                      AND (${ingestionState.state}->>'historyId') IS NOT NULL
                      AND ${newId}::bigint > (${ingestionState.state}->>'historyId')::bigint
                      THEN jsonb_set(${ingestionState.state}, '{coverageGap}', 'false')
                    ELSE ${ingestionState.state}
                  END,
                  '{coverageGap}', 'true'
                )
              WHEN ${listingHolds}
                THEN jsonb_set(${ingestionState.state}, '{coverageGap}', 'false')
              WHEN ${newId}::text IS NOT NULL
                AND (${ingestionState.state}->>'historyId') IS NOT NULL
                AND ${newId}::bigint > (${ingestionState.state}->>'historyId')::bigint
                THEN jsonb_set(${ingestionState.state}, '{coverageGap}', 'false')
              ELSE ${ingestionState.state}
            END,
            '{historyId}',
            CASE
              WHEN ${newId}::text IS NULL
                THEN ${ingestionState.state}->'historyId'
              WHEN (${ingestionState.state}->>'historyId') IS NULL
                THEN to_jsonb(${newId}::text)
              WHEN ${newId}::bigint > (${ingestionState.state}->>'historyId')::bigint
                THEN to_jsonb(${newId}::text)
              ELSE ${ingestionState.state}->'historyId'
            END
          )
        `,
        lastSyncAt: now,
        lastWebhookSyncAt: args.webhookSyncCompleted ? now : ingestionState.lastWebhookSyncAt,
        lastFullSyncAt: args.fullSync ? now : ingestionState.lastFullSyncAt,
        lastFallbackInsertAt: fallbackInsertAt
          ? sql`greatest(${ingestionState.lastFallbackInsertAt}, ${fallbackInsertAt}::timestamptz)`
          : ingestionState.lastFallbackInsertAt,
        // `least` skips NULL, so a listing after a break starts the sight over at its window.
        coverageSince: coverageGapValue
          ? sql`NULL`
          : listing
            ? sql`CASE
                WHEN ${listingHolds}
                  THEN least(${ingestionState.coverageSince}, ${listing.since}::timestamptz)
                ELSE ${ingestionState.coverageSince}
              END`
            : ingestionState.coverageSince,
        coverageBrokenAt: coverageGapValue ? now : ingestionState.coverageBrokenAt,
        updatedAt: now,
      },
    });
}

/**
 * Seed the history cursor when no row exists. A watch renewal must not reset an existing cursor, or
 * mail between the last poll and now is skipped.
 */
export async function seedGmailHistoryCursorIfAbsent(args: {
  credentialId: string;
  historyId: string;
}): Promise<void> {
  const existing = await db()
    .select({ id: ingestionState.id })
    .from(ingestionState)
    .where(
      and(
        eq(ingestionState.credentialId, args.credentialId),
        eq(ingestionState.stream, "messages"),
      ),
    );

  if (existing[0]) return;

  // Seed a cursor. The FK needs userId from the credential.
  const credRow = (
    await db()
      .select({ userId: integrationCredentials.userId })
      .from(integrationCredentials)
      .where(eq(integrationCredentials.id, args.credentialId))
  )[0];

  if (!credRow) {
    throw new Error(`[gmail.ingest] credential vanished mid-install: ${args.credentialId}`);
  }

  await db()
    .insert(ingestionState)
    .values({
      credentialId: args.credentialId,
      userId: credRow.userId,
      provider: "google",
      stream: "messages",
      state: { historyId: args.historyId } satisfies GmailIngestionStateInput,
      lastSyncAt: null,
      lastFullSyncAt: null,
      // The history chain from the watch baseline stores every message added after the seed.
      coverageSince: new Date(),
    })
    .onConflictDoNothing({
      target: [ingestionState.credentialId, ingestionState.stream],
    });
}

/**
 * Install or renew a Gmail watch, then seed the cursor. Every install site must use this: without a
 * cursor, `pollGmailHistory` falls into a full re-sync every time. `null` state means mailbox
 * writes are disabled (#278) and no watch exists.
 */
export async function installGmailWatchAndSeedCursor(args: {
  credentialId: string;
  topicName: string;
  labelIds?: string[] | undefined;
}): Promise<GmailWatchState | null> {
  const state = await installGmailWatch(args);

  if (state) {
    await seedGmailHistoryCursorIfAbsent({
      credentialId: args.credentialId,
      historyId: state.baselineHistoryId,
    });
  }

  return state;
}

// ---------------------------------------------------------------------------
// Delta sync via users.history.list
// ---------------------------------------------------------------------------

export interface PollHistoryArgs {
  credentialId: string;
  /** `undefined` for a direct call. */
  reason?: GmailPollHistoryReason | undefined;
  /** Page cap, against a runaway walk after a long-silent watch. */
  maxPages?: number | undefined;
  /** Deferred attachment ingest sink. Production wires `enqueueGmailMediaIngest`. */
  scheduleMediaIngest?: ScheduleGmailMediaIngest | undefined;
  /** Test seam. */
  deps?: { mailbox?: Pick<GmailMailbox, "listHistory" | "getMessage"> | undefined } | undefined;
}

export interface PollHistoryResult {
  /** Number of history pages fetched. */
  pagesFetched: number;
  inserted: number;
  /** Messages already on file. */
  skipped: number;
  /** Self-authored mail dropped (#211). */
  ignored: number;
  errors: number;
  chunksWritten: number;
  embedFailures: number;
  cursorBefore: string | null;
  cursorAfter: string | null;
  /** The cursor returned 404, so this run did a full re-ingest. Expected now and then. */
  fullResync: boolean;
  insertedDocumentIds: string[];
  /**
   * `[]` on the main path, which embeds inline. The fallbacks forward `ingestRecentGmail`'s value.
   */
  unembeddedDocumentIds: string[];
  /** Non-sent inserts, for triage. */
  triageDocumentIds: string[];
  /** SENT docs that drive reply re-eval (#282), including rows another path inserted first. */
  sentDocumentIds: string[];
  /** Threads to reconcile against live Gmail (#279). */
  touchedThreadIds: string[];
  userId: string;
}

/**
 * Delta sync from the stored `historyId` cursor through `users.history.list`. With no entries,
 * adopt the response's top-level `historyId` so a quiet mailbox does not go stale. A 404 means the
 * cursor is past Gmail's retention, so fall back to a full re-ingest. Idempotent: inserts conflict
 * on `(userId, source, sourceId)`.
 */
export async function pollGmailHistory(args: PollHistoryArgs): Promise<PollHistoryResult> {
  const startedAt = new Date();
  const cred = await loadCredentialOrThrow(args.credentialId);
  const mailbox = args.deps?.mailbox ?? gmailMailbox({ credentialId: args.credentialId });
  const { historyId: cursorBefore } = await loadIngestionState(args.credentialId);

  if (!cursorBefore) {
    // No cursor yet. Recent ingest also seeds it.
    const recent = await ingestRecentGmail({
      credentialId: args.credentialId,
      maxMessages: 200,
      scheduleMediaIngest: args.scheduleMediaIngest,
    });

    return {
      pagesFetched: 0,
      inserted: recent.inserted,
      skipped: recent.skipped,
      ignored: recent.ignored,
      errors: recent.errors,
      chunksWritten: recent.chunksWritten,
      embedFailures: recent.embedFailures,
      cursorBefore: null,
      cursorAfter: recent.highWaterHistoryId,
      fullResync: true,
      insertedDocumentIds: recent.insertedDocumentIds,
      unembeddedDocumentIds: recent.unembeddedDocumentIds,
      triageDocumentIds: recent.triageDocumentIds,
      sentDocumentIds: recent.sentDocumentIds,
      touchedThreadIds: recent.touchedThreadIds,
      userId: cred.userId,
    };
  }

  const maxPages = args.maxPages ?? 50;
  let pagesFetched = 0;
  let pageToken: string | undefined;
  const messageIds = new Map<string, string>();
  let latestHistoryId: string = cursorBefore;

  try {
    while (pagesFetched < maxPages) {
      const page = await mailbox.listHistory({
        startHistoryId: cursorBefore,
        pageToken,
      });

      pagesFetched++;

      for (const entry of page.entries) {
        for (const id of collectAddedMessageIds(entry)) {
          // Keep the revision of the addition. `messages.get` can return a later one from a label
          // change.
          if (!messageIds.has(id)) messageIds.set(id, entry.id);
        }

        if (compareHistoryIds(entry.id, latestHistoryId) > 0) latestHistoryId = entry.id;
      }

      // Quiet period: adopt the mailbox's current `historyId`.
      if (page.entries.length === 0 && page.historyId) {
        if (compareHistoryIds(page.historyId, latestHistoryId) > 0) {
          latestHistoryId = page.historyId;
        }
      }

      if (!page.nextPageToken) break;
      pageToken = page.nextPageToken;
    }
  } catch (err) {
    if (isHistoryGoneError(err)) {
      logger.warn(`[gmail.ingestor] history cursor stale for ${args.credentialId}; full re-ingest`);

      // Record the break before the re-sync lists the mailbox. The listing then starts after
      // the break, so a complete read closes the gap and proves sight over its window; a read
      // cut at its cap, or with a failed message, keeps the gap open and proves nothing (#560b).
      await upsertIngestionState({
        credentialId: cred.credentialId,
        userId: cred.userId,
        historyId: null,
        fullSync: false,
        coverageGap: true,
      });

      const recent = await ingestRecentGmail({
        credentialId: args.credentialId,
        maxMessages: 500,
        coverageGap: true,
        scheduleMediaIngest: args.scheduleMediaIngest,
      });

      return {
        pagesFetched,
        inserted: recent.inserted,
        skipped: recent.skipped,
        ignored: recent.ignored,
        errors: recent.errors,
        chunksWritten: recent.chunksWritten,
        embedFailures: recent.embedFailures,
        cursorBefore,
        cursorAfter: recent.highWaterHistoryId,
        fullResync: true,
        insertedDocumentIds: recent.insertedDocumentIds,
        unembeddedDocumentIds: recent.unembeddedDocumentIds,
        triageDocumentIds: recent.triageDocumentIds,
        sentDocumentIds: recent.sentDocumentIds,
        touchedThreadIds: recent.touchedThreadIds,
        userId: cred.userId,
      };
    }

    throw err;
  }

  let inserted = 0;
  let skipped = 0;
  let ignored = 0;
  let errors = 0;
  let chunksWritten = 0;
  let embedFailures = 0;
  const insertedDocumentIds: string[] = [];
  const triageDocumentIds: string[] = [];
  const sentDocumentIds: string[] = [];
  const touchedThreadIds = new Set<string>();

  let insertedHistoryId: string | null = null;
  // The add record of the earliest message a later run can still fetch. The cursor must stay
  // below it, or `history.list` never returns that record again and the mail is lost.
  let earliestRetryableHistoryId: string | null = null;

  for (const [id, addedHistoryId] of messageIds) {
    try {
      const message = await mailbox.getMessage({ id, format: "full" });
      const result = await persistMessage(cred, message);

      if (result.outcome === "inserted") {
        inserted++;

        if (!insertedHistoryId || compareHistoryIds(addedHistoryId, insertedHistoryId) > 0) {
          insertedHistoryId = addedHistoryId;
        }

        insertedDocumentIds.push(result.documentId);

        if (result.isSent) sentDocumentIds.push(result.documentId);
        else triageDocumentIds.push(result.documentId);

        if (message.threadId) touchedThreadIds.add(message.threadId);

        try {
          const embed = await indexDocument({ documentId: result.documentId });
          chunksWritten += embed.chunksWritten;
        } catch (err) {
          embedFailures++;
          logger.warn({ err }, `[gmail.ingestor] poll embed failed for doc=${result.documentId}`);
        }
      } else if (result.outcome === "ignored") {
        ignored++;
      } else {
        skipped++;

        if (result.isSent) {
          sentDocumentIds.push(result.documentId);

          if (message.threadId) touchedThreadIds.add(message.threadId);
        }
      }

      await scheduleMediaAttachmentsAfterPersist({
        cred,
        message,
        persistResult: result,
        schedule: args.scheduleMediaIngest,
        logId: id,
      });
    } catch (err) {
      errors++;
      logger.warn({ err }, `[gmail.ingestor] poll fetch failed for message=${id}`);

      if (
        isRetryableMessageFailure(err) &&
        (!earliestRetryableHistoryId ||
          compareHistoryIds(addedHistoryId, earliestRetryableHistoryId) < 0)
      ) {
        earliestRetryableHistoryId = addedHistoryId;
      }
    }
  }

  const cursorAfter = earliestRetryableHistoryId
    ? holdCursorBefore(earliestRetryableHistoryId, cursorBefore, latestHistoryId)
    : latestHistoryId;

  // An old internalDate can hide announced mail from the realtime search, so a late insert proves
  // nothing.
  const pushedHistoryId =
    args.reason === "poll-fallback" && insertedHistoryId
      ? await loadHighestReceiptHistoryId(args.credentialId)
      : null;

  const unannouncedInsert =
    insertedHistoryId !== null &&
    (!pushedHistoryId || compareHistoryIds(insertedHistoryId, pushedHistoryId) > 0);

  // Stamp the poll start, so fetch latency cannot age the evidence (#998). The full re-sync
  // branches above skip this: a backlog says nothing about push liveness.
  await upsertIngestionState({
    credentialId: cred.credentialId,
    userId: cred.userId,
    historyId: cursorAfter,
    fullSync: false,
    fallbackInsertAt: args.reason === "poll-fallback" && unannouncedInsert ? startedAt : undefined,
  });

  return {
    pagesFetched,
    inserted,
    skipped,
    ignored,
    errors,
    chunksWritten,
    embedFailures,
    cursorBefore,
    cursorAfter,
    fullResync: false,
    insertedDocumentIds,
    unembeddedDocumentIds: [],
    triageDocumentIds,
    sentDocumentIds,
    touchedThreadIds: Array.from(touchedThreadIds),
    userId: cred.userId,
  };
}

// ---------------------------------------------------------------------------
// Label changes via users.history.list, on their own cursor (triage-theory-v1 slice 5)
// ---------------------------------------------------------------------------

/**
 * The two history cursors of a Gmail credential. `pollGmailRecent` moves the `messages` cursor
 * past every record below the newest message that it stores, so a label record there would never
 * be read. The label changes keep their own cursor.
 */
type GmailHistoryStream = "messages" | "labels";

export interface PollLabelChangesArgs {
  credentialId: string;
  /**
   * Gets the changes of this read, at most `GMAIL_LABEL_CORRECTIONS_MAX_THREADS` threads in each
   * call. The cursor moves only after each call resolves. A call that throws holds the cursor, so
   * the next poll reads the same changes again.
   */
  apply: (changes: Omit<GmailLabelCorrectionsRequest, "credentialId">) => Promise<void>;
  /** Page cap, against a runaway walk. The next run continues from the cursor. */
  maxPages?: number | undefined;
  /** Test seam. */
  deps?: { mailbox?: Pick<GmailMailbox, "listHistory"> | undefined } | undefined;
}

export interface PollLabelChangesResult {
  pagesFetched: number;
  threadsChanged: number;
  cursorBefore: string | null;
  cursorAfter: string | null;
  /** No usable cursor: this run set or dropped it and read no change. */
  reseeded: boolean;
}

/**
 * Read the label changes since the `labels` cursor through `users.history.list`. The reader does
 * not decide what a change means. With no cursor, it starts at the `messages` cursor, so a change
 * before that is not read. A 404 drops the cursor, and the next run starts again: the changes in
 * that gap are lost.
 */
export async function pollGmailLabelChanges(
  args: PollLabelChangesArgs,
): Promise<PollLabelChangesResult> {
  const cred = await loadCredentialOrThrow(args.credentialId);
  const mailbox = args.deps?.mailbox ?? gmailMailbox({ credentialId: args.credentialId });
  const { historyId: cursorBefore } = await loadIngestionState(args.credentialId, "labels");

  if (!cursorBefore) {
    const { historyId: start } = await loadIngestionState(args.credentialId);

    if (start) await advanceGmailLabelCursor(cred, start);

    return { pagesFetched: 0, threadsChanged: 0, cursorBefore, cursorAfter: start, reseeded: true };
  }

  const maxPages = args.maxPages ?? 50;
  let pagesFetched = 0;
  let pageToken: string | undefined;
  let latestHistoryId: string = cursorBefore;
  const byThread = new Map<string, { added: Set<string>; removed: Set<string> }>();

  const threadChanges = (threadId: string) => {
    const existing = byThread.get(threadId);

    if (existing) return existing;
    const created = { added: new Set<string>(), removed: new Set<string>() };
    byThread.set(threadId, created);

    return created;
  };

  try {
    while (pagesFetched < maxPages) {
      const page = await mailbox.listHistory({
        startHistoryId: cursorBefore,
        historyTypes: ["labelAdded", "labelRemoved"],
        pageToken,
      });

      pagesFetched++;

      for (const entry of page.entries) {
        for (const change of entry.labelsAdded ?? []) {
          const { added } = threadChanges(change.message.threadId);

          for (const id of change.labelIds ?? []) added.add(id);
        }

        for (const change of entry.labelsRemoved ?? []) {
          const { removed } = threadChanges(change.message.threadId);

          for (const id of change.labelIds ?? []) removed.add(id);
        }

        if (compareHistoryIds(entry.id, latestHistoryId) > 0) latestHistoryId = entry.id;
      }

      // Quiet period: adopt the mailbox's current `historyId`.
      if (page.entries.length === 0 && page.historyId) {
        if (compareHistoryIds(page.historyId, latestHistoryId) > 0) {
          latestHistoryId = page.historyId;
        }
      }

      if (!page.nextPageToken) break;
      pageToken = page.nextPageToken;
    }
  } catch (err) {
    if (!isHistoryGoneError(err)) throw err;

    logger.warn(
      `[gmail.ingestor] label cursor stale for ${args.credentialId}; label changes in the gap are lost`,
    );
    await db()
      .delete(ingestionState)
      .where(
        and(
          eq(ingestionState.credentialId, args.credentialId),
          eq(ingestionState.stream, "labels"),
        ),
      );

    return { pagesFetched, threadsChanged: 0, cursorBefore, cursorAfter: null, reseeded: true };
  }

  const labelChanges = Array.from(
    byThread,
    ([threadId, { added, removed }]): GmailLabelChange => ({
      threadId,
      addedLabelIds: [...added],
      removedLabelIds: [...removed],
    }),
  );

  for (let i = 0; i < labelChanges.length; i += GMAIL_LABEL_CORRECTIONS_MAX_THREADS) {
    await args.apply({
      userId: cred.userId,
      labelChanges: labelChanges.slice(i, i + GMAIL_LABEL_CORRECTIONS_MAX_THREADS),
    });
  }

  if (latestHistoryId !== cursorBefore) await advanceGmailLabelCursor(cred, latestHistoryId);

  return {
    pagesFetched,
    threadsChanged: labelChanges.length,
    cursorBefore,
    cursorAfter: latestHistoryId,
    reseeded: false,
  };
}

/** Set the `labels` cursor. It moves only to a higher id, because two polls can race. */
async function advanceGmailLabelCursor(cred: CredentialContext, historyId: string): Promise<void> {
  const now = new Date();

  await db()
    .insert(ingestionState)
    .values({
      credentialId: cred.credentialId,
      userId: cred.userId,
      provider: "google",
      stream: "labels",
      state: { historyId } satisfies GmailIngestionStateInput,
      lastSyncAt: now,
    })
    .onConflictDoUpdate({
      target: [ingestionState.credentialId, ingestionState.stream],
      set: {
        state: sql`CASE
          WHEN (${ingestionState.state}->>'historyId') IS NULL
            OR ${historyId}::bigint > (${ingestionState.state}->>'historyId')::bigint
            THEN jsonb_set(${ingestionState.state}, '{historyId}', to_jsonb(${historyId}::text))
          ELSE ${ingestionState.state}
        END`,
        lastSyncAt: now,
        updatedAt: now,
      },
    });
}

// ---------------------------------------------------------------------------
// Realtime sync via users.messages.list (ADR-0037)
// ---------------------------------------------------------------------------

interface PollRecentDeps {
  mailbox?: Pick<GmailMailbox, "listMessages" | "getMessage"> | undefined;
  /** Deferred attachment ingest sink. Production wires `enqueueGmailMediaIngest`. */
  scheduleMediaIngest?: ScheduleGmailMediaIngest | undefined;
}

export interface PollRecentArgs {
  credentialId: string;
  /** Search window for `newer_than:<window>`. */
  window?: string | undefined;
  /** Soft cap on messages considered. */
  maxMessages?: number | undefined;
  /** Concurrency for the per-message fetch and persist. */
  concurrency?: number | undefined;
  /** Pub/Sub push historyId for gap detection (#560b). */
  pushHistoryId?: string | undefined;
  /** Test seam. */
  deps?: PollRecentDeps | undefined;
}

export interface PollRecentResult {
  /** Messages returned by `messages.list`. */
  listed: number;
  /** Freshly persisted documents. */
  inserted: number;
  /** Messages already on file. */
  skipped: number;
  /** Self-authored mail dropped (#211). */
  ignored: number;
  errors: number;
  cursorBefore: string | null;
  cursorAfter: string | null;
  /**
   * Highest receipt `historyId` delivered inside the recent-push window that `cursorAfter` did
   * not pass, or `null` when the poll covered its burst (or no recent receipt exists). The
   * worker schedules the follow-up from this.
   */
  uncoveredPushHistoryId: string | null;
  insertedDocumentIds: string[];
  /**
   * The only deferred-embed path: equals `insertedDocumentIds`, so Voyage stays off tag latency
   * (ADR-0037).
   */
  unembeddedDocumentIds: string[];
  /** Non-sent inserts, for triage. */
  triageDocumentIds: string[];
  /** SENT docs that drive reply re-eval (#282), including rows the catch-up path inserted first. */
  sentDocumentIds: string[];
  /** Threads to reconcile against live Gmail (#279). */
  touchedThreadIds: string[];
  userId: string;
}

/**
 * Realtime fetch on a Pub/Sub push (ADR-0037). Uses the search index (`messages.list`), which
 * updates in seconds, not `history.list`, which can lag the push by minutes. Moves the cursor
 * forward only. Does not embed; the caller triages first, then indexes. The `poll-fallback` sweep
 * through `pollGmailHistory` catches what this misses.
 *
 * It also reports an uncovered push: the highest receipt id delivered inside the recent window
 * (the burst dedup drops that push's retriggering poll) that the final cursor did not pass. The
 * `gmail.poll_recent` worker schedules the one follow-up such a poll may spawn.
 */
export async function pollGmailRecent(args: PollRecentArgs): Promise<PollRecentResult> {
  const mailbox = args.deps?.mailbox ?? gmailMailbox({ credentialId: args.credentialId });
  const scheduleMediaIngest = args.deps?.scheduleMediaIngest;

  // Receipts delivered just before the poll start can still name the change its burst should
  // have covered; the recency window guards against counting stale receipts instead.
  const pollStartedAt = new Date();

  // Independent reads, so run them together.
  const [cred, state] = await Promise.all([
    loadCredentialOrThrow(args.credentialId),
    loadIngestionState(args.credentialId),
  ]);

  const cursorBefore = state.historyId;

  // Receipts land even when BullMQ dedups the job, so they hold the highest pushed id (#560b).
  const latestReceiptHistoryId = await loadHighestReceiptHistoryId(args.credentialId);

  const windowExpr = args.window ?? "5m";
  const cap = args.maxMessages ?? 50;
  const concurrency = args.concurrency ?? 5;

  const refs: { id: string; threadId: string }[] = [];
  let pageToken: string | undefined;

  while (refs.length < cap) {
    const page = await mailbox.listMessages({
      q: `newer_than:${windowExpr}`,
      maxResults: Math.min(100, cap - refs.length),
      pageToken,
    });

    refs.push(...page.messages);

    if (!page.nextPageToken) break;
    pageToken = page.nextPageToken;
  }

  // Keep known SENT rows: the realtime path must still force the thread's reply re-eval.
  const { unknownRefs, knownRefs, knownSentDocs } = refs.length
    ? await partitionKnownGmailRefs(cred.userId, refs)
    : { unknownRefs: [], knownRefs: [], knownSentDocs: [] };

  let skipped = refs.length - unknownRefs.length;
  let inserted = 0;
  let ignored = 0;
  let errors = 0;
  let highWaterHistoryId: string | null = cursorBefore;
  const insertedDocumentIds: string[] = [];
  const triageDocumentIds: string[] = [];
  const sentDocumentIds: string[] = knownSentDocs.map((doc) => doc.documentId);

  const touchedThreadIds = new Set(
    knownSentDocs.map((doc) => doc.threadId).filter((threadId) => threadId !== null),
  );

  await mapConcurrent(unknownRefs, concurrency, async (ref) => {
    try {
      const message = await mailbox.getMessage({ id: ref.id, format: "full" });
      const result = await persistMessage(cred, message);

      if (result.outcome === "inserted") {
        inserted++;
        insertedDocumentIds.push(result.documentId);

        if (result.isSent) sentDocumentIds.push(result.documentId);
        else triageDocumentIds.push(result.documentId);

        if (message.threadId) touchedThreadIds.add(message.threadId);
      } else if (result.outcome === "ignored") {
        ignored++;
      } else {
        // Raced `pollGmailHistory` or a duplicate webhook.
        skipped++;

        if (result.isSent) {
          sentDocumentIds.push(result.documentId);

          if (message.threadId) touchedThreadIds.add(message.threadId);
        }
      }

      await scheduleMediaAttachmentsAfterPersist({
        cred,
        message,
        persistResult: result,
        schedule: scheduleMediaIngest,
        logId: ref.id,
      });

      if (
        message.historyId &&
        (!highWaterHistoryId || compareHistoryIds(message.historyId, highWaterHistoryId) > 0)
      ) {
        highWaterHistoryId = message.historyId;
      }
    } catch (err) {
      errors++;
      logger.warn({ err }, `[gmail.ingestor] poll-recent fetch failed for message=${ref.id}`);
    }
  });

  // Re-schedule known messages still flagged `mediaPending`. The job fetches the message itself.
  if (knownRefs.length > 0 && scheduleMediaIngest) {
    await mapConcurrent(knownRefs, concurrency, async (ref) => {
      await scheduleGmailMediaIngestBestEffort({
        credentialId: args.credentialId,
        messageId: ref.id,
        documentId: ref.documentId,
        schedule: scheduleMediaIngest,
        logId: ref.id,
      });
    });
  }

  // A large jump from the cursor to the pushed id means the watch or the process was down. The 5m
  // search window cannot reach those events, so flag a coverage gap (#560b).
  const COVERAGE_GAP_THRESHOLD = 1000;
  let coverageGap = false;

  if (cursorBefore && latestReceiptHistoryId) {
    try {
      const jump = BigInt(latestReceiptHistoryId) - BigInt(cursorBefore);

      if (jump > BigInt(COVERAGE_GAP_THRESHOLD)) {
        coverageGap = true;
        logger.warn(
          `[gmail.ingestor] coverage gap detected for ${args.credentialId}: ` +
            `cursor=${cursorBefore} push=${latestReceiptHistoryId} jump=${jump}`,
        );
      }
    } catch {
      // Non-numeric historyId: ignore.
    }
  }

  // The search window is the only evidence this path has. A failed fetch, or a list cut at the cap,
  // leaves mail below the high-water mark that this run did not store. Moving the cursor past it
  // would hide its add record from the `pollGmailHistory` catch-up (ADR-0037), so hold the cursor.
  const listTruncated = refs.length >= cap;
  const cursorAfter = errors > 0 || listTruncated ? cursorBefore : highWaterHistoryId;

  // Record webhook success even for an empty search.
  const cursorAdvanced = Boolean(cursorAfter && cursorAfter !== cursorBefore);

  if (cursorAdvanced || coverageGap || errors === 0) {
    await upsertIngestionState({
      credentialId: cred.credentialId,
      userId: cred.userId,
      historyId: cursorAfter,
      fullSync: false,
      coverageGap,
      webhookSyncCompleted: errors === 0,
    });
  }

  // The burst dedup leaves each push receipt as the only trace of a change no other poll will
  // report (#560b). A receipt inside the recent window whose id the cursor never passed names a
  // change this poll should have covered — a message the search index filed after the list read.
  let uncoveredPushHistoryId: string | null = null;

  const recentPushHistoryId = await loadRecentReceiptHistoryId(
    args.credentialId,
    new Date(pollStartedAt.getTime() - GMAIL_RECENT_PUSH_WINDOW_MS),
  );

  if (
    cursorAfter &&
    recentPushHistoryId &&
    compareHistoryIds(recentPushHistoryId, cursorAfter) > 0
  ) {
    uncoveredPushHistoryId = recentPushHistoryId;
  }

  return {
    listed: refs.length,
    inserted,
    skipped,
    ignored,
    errors,
    cursorBefore,
    cursorAfter,
    uncoveredPushHistoryId,
    insertedDocumentIds,
    unembeddedDocumentIds: insertedDocumentIds,
    triageDocumentIds,
    sentDocumentIds,
    touchedThreadIds: Array.from(touchedThreadIds),
    userId: cred.userId,
  };
}

interface KnownSentGmailDoc {
  documentId: string;
  threadId: string | null;
}

async function partitionKnownGmailRefs(
  userId: string,
  refs: { id: string; threadId: string }[],
): Promise<{
  unknownRefs: { id: string; threadId: string }[];
  /** Known messages flagged `mediaPending`, to re-schedule. */
  knownRefs: { id: string; threadId: string; documentId: string }[];
  knownSentDocs: KnownSentGmailDoc[];
}> {
  const ids = refs.map((r) => r.id);

  const existing = await db()
    .select({
      id: documents.id,
      sourceId: documents.sourceId,
      sourceThreadId: documents.sourceThreadId,
      metadata: documents.metadata,
    })
    .from(documents)
    .where(
      and(
        eq(documents.userId, userId),
        eq(documents.source, "gmail"),
        inArray(documents.sourceId, ids),
      ),
    );

  const parsed = existing.map((row) => ({
    ...row,
    metadata: parseGmailDocumentMetadata(row.metadata),
  }));

  const known = new Map(parsed.map((row) => [row.sourceId, row]));
  const unknownRefs = refs.filter((r) => !known.has(r.id));

  const knownRefs = refs.flatMap((r) => {
    const row = known.get(r.id);

    return row?.metadata.mediaPending === true
      ? [{ id: r.id, threadId: r.threadId, documentId: row.id }]
      : [];
  });

  const knownSentDocs: KnownSentGmailDoc[] = [];

  for (const row of parsed) {
    if (isSentGmailMetadata(row.metadata)) {
      knownSentDocs.push({ documentId: row.id, threadId: row.sourceThreadId });
    }
  }

  return { unknownRefs, knownRefs, knownSentDocs };
}

/** Added message ids from a history entry. The caller dedupes. */
function collectAddedMessageIds(entry: GmailHistoryEntry): string[] {
  const out: string[] = [];

  for (const m of entry.messagesAdded ?? []) out.push(m.message.id);

  // `messages` is the union per the Gmail docs. Kept in case the historyTypes filter is dropped.
  for (const m of entry.messages ?? []) out.push(m.id);

  return out;
}

/** History cursor and coverage-gap flag for a credential's stream. */
async function loadIngestionState(
  credentialId: string,
  stream: GmailHistoryStream = "messages",
): Promise<{ historyId: string | null; coverageGap: boolean }> {
  const rows = await db()
    .select({ state: ingestionState.state })
    .from(ingestionState)
    .where(and(eq(ingestionState.credentialId, credentialId), eq(ingestionState.stream, stream)));

  const state = parseGmailIngestionState(rows[0]?.state);

  return { historyId: state.historyId ?? null, coverageGap: state.coverageGap === true };
}

/** Highest pushed historyId from receipts; they land even when BullMQ dedups the job (#560b). */
async function loadHighestReceiptHistoryId(credentialId: string): Promise<string | null> {
  const { typedEventReceipts } = await import("@alfred/db/schemas");

  const rows = await db()
    .select({
      // Delivery order is not revision order. Validate the text, then compare exactly as numeric.
      historyId: max(sql<string>`CASE
        WHEN ${typedEventReceipts.historyId} ~ '^[0-9]+$'
        THEN ${typedEventReceipts.historyId}::numeric
      END`),
    })
    .from(typedEventReceipts)
    .where(eq(typedEventReceipts.credentialId, credentialId));

  return rows[0]?.historyId ?? null;
}

/**
 * Highest pushed historyId from receipts delivered since `since`, read at poll end: a receipt the
 * burst dedup replaced with no poll is still the only trace of its change.
 */
async function loadRecentReceiptHistoryId(
  credentialId: string,
  since: Date,
): Promise<string | null> {
  const { typedEventReceipts } = await import("@alfred/db/schemas");

  const rows = await db()
    .select({
      // Delivery order is not revision order. Validate the text, then compare exactly as numeric.
      historyId: max(sql<string>`CASE
        WHEN ${typedEventReceipts.historyId} ~ '^[0-9]+$'
        THEN ${typedEventReceipts.historyId}::numeric
      END`),
    })
    .from(typedEventReceipts)
    .where(
      and(
        eq(typedEventReceipts.credentialId, credentialId),
        gt(typedEventReceipts.deliveredAt, since),
      ),
    );

  return rows[0]?.historyId ?? null;
}

/**
 * Active Gmail cursors. The sweep omits `before`, so a recent poll cannot suppress catch-up. A
 * credential with no `ingestion_state` row is not returned.
 */
export async function findCredentialsNeedingPoll(
  before?: Date,
): Promise<{ credentialId: string; userId: string }[]> {
  const rows = await db()
    .select({
      credentialId: ingestionState.credentialId,
      userId: ingestionState.userId,
      lastSyncAt: ingestionState.lastSyncAt,
      status: integrationCredentials.status,
    })
    .from(ingestionState)
    .innerJoin(integrationCredentials, eq(integrationCredentials.id, ingestionState.credentialId))
    .where(and(eq(ingestionState.provider, "google"), eq(ingestionState.stream, "messages")));

  return rows
    .filter((r) => r.status === "active")
    .filter((r) => !before || !r.lastSyncAt || r.lastSyncAt < before)
    .map((r) => ({ credentialId: r.credentialId, userId: r.userId }));
}
