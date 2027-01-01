/** The asks that a briefing names, and why it named them (ADR-0139 decision 10). */

import { z } from "zod";

/**
 * Why a sent briefing named an ask. `carried` is the start rule: the ask was in a briefing from
 * before this record, so it counts as named and gets no "no deadline" reminder.
 */
export const BRIEFING_ASK_MENTION_REASONS = ["new", "changed", "reminder", "carried"] as const;

export type BriefingAskMentionReason = (typeof BRIEFING_ASK_MENTION_REASONS)[number];

export const BRIEFING_ASK_SUMMARY_MAX = 300;

/** The most characters of the words that find an ask in the body. */
export const BRIEFING_ASK_ANCHOR_MAX = 500;

/**
 * One piece of evidence, as a key that any source can give: a document id, or the key that code
 * makes for a loop, a deploy, a calendar event, or an MCP result. Code makes that key as a hash,
 * so it holds no outside words. The hash covers the state, so a new state is a new key.
 */
export const briefingAskEvidenceKeySchema = z.string().min(1).max(600);

/**
 * The deadline that the source states. Code checked that the document holds the quote. `date` is
 * what the model understood from the quote, so the quote stays with it.
 */
export const briefingAskDeadlineSchema = z.object({
  /** YYYY-MM-DD, the day that the source names. */
  date: z.iso.date(),
  quote: z.string().min(1).max(500),
  documentId: z.string().min(1),
});

export type BriefingAskDeadline = z.infer<typeof briefingAskDeadlineSchema>;

/** One ask that the composed prose names. Send writes it to the record. */
export const briefingAskMentionSchema = z.object({
  askId: z.string().min(1),
  summary: z.string().min(1).max(BRIEFING_ASK_SUMMARY_MAX),
  /**
   * Words of the one body sentence that names the ask. An edit that removes the sentence removes
   * the mention too, so the record never holds an ask that the user did not get.
   */
  anchor: z.string().min(1).max(BRIEFING_ASK_ANCHOR_MAX),
  reason: z.enum(BRIEFING_ASK_MENTION_REASONS).exclude(["carried"]),
  /** For a new ask, all its evidence. Else only the evidence that the ask does not hold yet. */
  evidence: z.array(briefingAskEvidenceKeySchema).max(50),
  deadline: briefingAskDeadlineSchema.nullable(),
  /** The evidence shows that the matter ended, so it gets no reminder. */
  ended: z.boolean(),
});

export type BriefingAskMention = z.infer<typeof briefingAskMentionSchema>;

/** Evidence about a known ask that the prose does not name: a repeated notice, or its end. */
export const briefingAskNoteSchema = briefingAskMentionSchema.pick({
  askId: true,
  evidence: true,
  ended: true,
});

export type BriefingAskNote = z.infer<typeof briefingAskNoteSchema>;

export const briefingAskRecordSchema = z.object({
  mentions: z.array(briefingAskMentionSchema).max(50),
  notes: z.array(briefingAskNoteSchema).max(50),
  /**
   * Asks whose due reminder the composer did not give, because the user's silence is the likely
   * answer (owner, 2027-01-01). The ask stays open and goes quiet until new evidence changes it.
   */
  letGo: z.array(z.string().min(1)).max(200).default([]),
});

export type BriefingAskRecord = z.infer<typeof briefingAskRecordSchema>;
