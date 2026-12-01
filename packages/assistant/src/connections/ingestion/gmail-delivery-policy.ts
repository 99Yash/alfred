import { z } from "zod";

/** Realtime polls collapse push bursts. History polls use active-job dedup instead. */
export const GMAIL_POLL_DEDUP_TTL_MS = 30_000;

/**
 * How far back a realtime poll counts receipts as part of its burst. The burst dedup drops a
 * retriggering push's poll, so a receipt landed inside this window is the only trace of its
 * change; the poll re-reads receipts at the end, and a cursor that ended below the highest
 * receipt id schedules one follow-up poll.
 */
export const GMAIL_RECENT_PUSH_WINDOW_MS = 60_000;

/** The sweep considers every active Gmail cursor on each run. */
export const GMAIL_POLL_SWEEP_INTERVAL_MS = 5 * 60_000;

/** Older than three sweeps means the sweep itself is not running, not a quiet mailbox (#998). */
export const GMAIL_SYNC_MAX_AGE_MS = 3 * GMAIL_POLL_SWEEP_INTERVAL_MS;

/** Grace for a delayed push, measured from the start of the history poll that found the change. */
export const GMAIL_PUSH_DELIVERY_GRACE_MS = 2 * GMAIL_POLL_SWEEP_INTERVAL_MS;

/**
 * Why a `gmail.poll_history` job ran. `webhook` is for manual replay or backfill. Gmail pushes every
 * mailbox change, so a message that only the `poll-fallback` sweep found is a missed push (#998).
 */
export const gmailPollHistoryReasonSchema = z.enum(["webhook", "poll-fallback"]);

export type GmailPollHistoryReason = z.infer<typeof gmailPollHistoryReasonSchema>;
