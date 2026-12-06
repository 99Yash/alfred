import type { TransitionTable } from "@alfred/contracts";
import { sql } from "drizzle-orm";
import { check, index, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { createId, inList, lifecycle_dates } from "../helpers";
import { user } from "./auth";

/** Every kind of email Alfred sends. Source of truth for `email_sends.kind`. */
export const NOTIFICATION_KINDS = [
  "briefing",
  "evening_recap",
  "approval",
  "skill_documented",
  "health_alert",
  "delivery_alert",
  "workflow_blocked",
  "inbound_forward",
] as const;

export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const EMAIL_SEND_STATUSES = ["queued", "sent", "failed"] as const;

export type EmailSendStatus = (typeof EMAIL_SEND_STATUSES)[number];

/**
 * The legal moves of `email_sends.status`. `notify` inserts a row as `queued`. Each write is a
 * compare-and-set on the source statuses of its target, so `sent` is terminal:
 * - the `notify` upsert moves queued or failed to queued, and clears the error;
 * - `markSent` moves queued or failed to sent;
 * - `markFailed` moves queued or failed to failed.
 * A row is failed before its send ends only when a concurrent `notify` call failed it.
 */
export const EMAIL_SEND_TRANSITIONS = {
  queued: ["queued", "sent", "failed"],
  sent: [],
  failed: ["queued", "sent", "failed"],
} as const satisfies TransitionTable<EmailSendStatus>;

/**
 * Outbound email log and idempotency ledger (ADR-0020).
 * `EMAIL_SEND_TRANSITIONS` states the status moves. The `(user_id, idempotency_key)` index makes a repeat send a no-op.
 *
 * Keys:
 *   `briefing:{userId}:{local day}:{slot}`
 *   `approval:{stagingId}`
 *   `health_alert:{userId}:{metric}:{local day}`
 *   `delivery_alert:{userId}:{source}:{local day}` (ADR-0100)
 *   `inbound_forward:{Resend received-email id}`
 *
 * `delivery_alert` is its own kind so weekly dedup reads only connection alerts. The sender
 * reads every page of recent sent rows, including arbitrary MCP connection ids.
 */
export const emailSends = pgTable(
  "email_sends",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId("ems")),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind").$type<NotificationKind>().notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    toAddress: text("to_address").notNull(),
    subject: text("subject").notNull(),
    /** Not used yet. */
    template: text("template"),
    /** Render input, kept to debug or re-render a failed send. */
    payload: jsonb("payload")
      .notNull()
      .default(sql`'{}'::jsonb`),
    status: text("status").$type<EmailSendStatus>().notNull().default("queued"),
    /** Resend's message id. */
    providerMessageId: text("provider_message_id"),
    error: text("error"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    ...lifecycle_dates,
  },
  (t) => [
    uniqueIndex("email_sends_idem_idx").on(t.userId, t.idempotencyKey),
    index("email_sends_user_kind_idx").on(t.userId, t.kind, t.createdAt),
    check("email_sends_kind_valid", sql`${t.kind} IN (${inList(NOTIFICATION_KINDS)})`),
    check("email_sends_status_valid", sql`${t.status} IN (${inList(EMAIL_SEND_STATUSES)})`),
  ],
);

export type EmailSend = typeof emailSends.$inferSelect;
