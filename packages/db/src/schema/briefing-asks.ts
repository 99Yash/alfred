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
    ...lifecycle_dates,
  },
  (t) => [index("briefing_asks_user_created_idx").on(t.userId, t.createdAt.desc())],
);

export type BriefingAskRow = typeof briefingAsks.$inferSelect;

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
