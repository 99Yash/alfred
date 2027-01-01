import {
  BRIEFING_ASK_MENTION_REASONS,
  type BriefingAskDeadline,
  type BriefingAskMentionReason,
} from "@alfred/contracts";
import { sql } from "drizzle-orm";
import { check, index, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

import { createId, inList, lifecycle_dates } from "../helpers";
import { user } from "./auth";
import { briefings } from "./briefings";

/**
 * One row for each user whose record has started. It says that the start rule ran, also when it
 * found nothing, and a send locks it, so two briefings cannot claim one reminder at the same time.
 */
export const briefingAskLedgers = pgTable("briefing_ask_ledgers", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  /** Null until a model call read the deadlines of the carried asks. Each compose tries again. */
  deadlinesReadAt: timestamp("deadlines_read_at", { withTimezone: true }),
  ...lifecycle_dates,
});

/**
 * One outcome that the user owes or waits for, as the briefings named it (ADR-0139 decision 10).
 * It is not a `document_asks` row, which is a request for a resume or a portfolio.
 */
export const briefingAsks = pgTable(
  "briefing_asks",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId("bask")),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** The composer's words. Model text about outside text, so a prompt holds it as untrusted. */
    summary: text("summary").notNull(),
    /** Evidence keys, oldest first. A key is never removed. */
    evidence: jsonb("evidence").$type<string[]>().notNull(),
    deadline: jsonb("deadline").$type<BriefingAskDeadline>(),
    /** Evidence showed that the matter ended. It stops the reminder; it is not a closure. */
    endedAt: timestamp("ended_at", { withTimezone: true }),
    /**
     * The window end of the briefing whose news set the summary, the deadline, and the end. An older
     * briefing that is sent late does not write over them.
     */
    newsAsOf: timestamp("news_as_of", { withTimezone: true }).notNull(),
    /** The briefing that gives the one reminder, or that let it go. New news clears it. */
    reminderBriefingId: text("reminder_briefing_id").references(() => briefings.id, {
      onDelete: "set null",
    }),
    ...lifecycle_dates,
  },
  (t) => [index("briefing_asks_user_created_idx").on(t.userId, t.createdAt.desc())],
);

export type BriefingAskRow = typeof briefingAsks.$inferSelect;

export type NewBriefingAsk = typeof briefingAsks.$inferInsert;

/** One row for each time that a sent briefing named an ask, and why. */
export const briefingAskMentions = pgTable(
  "briefing_ask_mentions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId("bam")),
    askId: text("ask_id")
      .notNull()
      .references(() => briefingAsks.id, { onDelete: "cascade" }),
    briefingId: text("briefing_id")
      .notNull()
      .references(() => briefings.id, { onDelete: "cascade" }),
    reason: text("reason").$type<BriefingAskMentionReason>().notNull(),
    /** When the accepted send started, not when its gather ended. */
    mentionedAt: timestamp("mentioned_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    check(
      "briefing_ask_mentions_reason_valid",
      sql`${t.reason} IN (${inList(BRIEFING_ASK_MENTION_REASONS)})`,
    ),
    uniqueIndex("briefing_ask_mentions_ask_briefing_idx").on(t.askId, t.briefingId),
    index("briefing_ask_mentions_briefing_idx").on(t.briefingId),
  ],
);

export type BriefingAskMentionRow = typeof briefingAskMentions.$inferSelect;
