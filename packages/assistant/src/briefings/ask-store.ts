/** The record of the asks that sent briefings named (ADR-0139 decision 10). */

import { meteredGenerateObject, route, untrustedText, UNTRUSTED_TEXT_RULE } from "@alfred/ai";
import {
  briefingAskDeadlineSchema,
  collapseWhitespace,
  decodeHtmlEntities,
  linkedGmailThreadIds,
  type BriefingAskDeadline,
  type BriefingAskRecord,
  type BriefingLoop,
  type DayShape,
  type IanaTimezone,
} from "@alfred/contracts";
import { db } from "@alfred/db";
import { createId, runAtomic, type DbRunner } from "@alfred/db/helpers";
import { briefingAskMentions, briefingAsks, briefings, documents } from "@alfred/db/schemas";
import { logger } from "@alfred/logging";
import { and, asc, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import type { LocalDateKey } from "@alfred/assistant/time";
import { reminderIsDue, type AskStanding, type KnownAsk } from "./ask-mentions";

/** The asks that one run compares with. The oldest over this count leave the composer's list. */
const KNOWN_ASKS_MAX = 80;

/** How far back the start rule reads the sent briefings. */
const CARRY_DAYS = 14;

/** The most threads that the start rule reads for a deadline, and the text of each mail. */
const CARRY_THREADS_MAX = 40;

const CARRY_MAIL_CHARS = 3_000;

const CARRY_TIMEOUT_MS = 90_000;

/** The evidence key of a loop. It holds the state, so a new state is new evidence. */
export function loopEvidenceKey(loop: BriefingLoop): string {
  const source = loop.source.kind === "integration" ? loop.source.slug : loop.source.serverId;
  const thing = loop.url ?? loop.title ?? loop.documentIds.join(",");

  return `loop:${source}:${loop.kind}:${thing}:${loop.stateCategory ?? "unknown"}`;
}

/** The evidence key of a deploy target. A new deployment is new evidence. */
export function deployEvidenceKey(deploy: NonNullable<DayShape["deploys"]>[number]): string {
  return `deploy:${deploy.provider}:${deploy.targetKey}:${deploy.attemptId}:${deploy.status}`;
}

export interface EvidenceDocument {
  readonly id: string;
  readonly threadId: string | null;
  readonly content: string;
}

export async function readEvidenceDocuments(
  userId: string,
  ids: readonly string[],
): Promise<EvidenceDocument[]> {
  if (ids.length === 0) return [];

  return db()
    .select({
      id: documents.id,
      threadId: documents.sourceThreadId,
      content: documents.content,
    })
    .from(documents)
    .where(and(eq(documents.userId, userId), inArray(documents.id, [...ids])));
}

/** The deadline, only when the named document holds the quote. The model cannot invent one. */
export function groundedDeadline(
  deadline: BriefingAskDeadline | null,
  sources: readonly Pick<EvidenceDocument, "id" | "content">[],
): BriefingAskDeadline | null {
  if (deadline === null) return null;
  const source = sources.find(({ id }) => id === deadline.documentId);
  const plain = (text: string) => collapseWhitespace(decodeHtmlEntities(text));
  const quote = plain(deadline.quote).trim();

  return source !== undefined && quote !== "" && plain(source.content).includes(quote)
    ? deadline
    : null;
}

/** Each ask of the record, and if its one reminder is due on the day of this briefing. */
export async function readAskStandings(args: {
  userId: string;
  today: LocalDateKey;
  timezone: IanaTimezone;
}): Promise<AskStanding[]> {
  const rows = await db()
    .select()
    .from(briefingAsks)
    .where(eq(briefingAsks.userId, args.userId))
    // An ask with a stated deadline can wait longer than the others for its reminder.
    .orderBy(
      sql`(${briefingAsks.deadline}->>'date' >= ${args.today}) desc nulls last`,
      desc(briefingAsks.updatedAt),
    )
    .limit(KNOWN_ASKS_MAX);

  if (rows.length === 0) return [];

  const [mentions, sources] = await Promise.all([
    db()
      .select()
      .from(briefingAskMentions)
      .where(
        inArray(
          briefingAskMentions.askId,
          rows.map((row) => row.id),
        ),
      )
      .orderBy(asc(briefingAskMentions.mentionedAt)),
    db()
      .select({ id: documents.id, threadId: documents.sourceThreadId })
      .from(documents)
      .where(
        and(
          eq(documents.userId, args.userId),
          inArray(documents.id, [...new Set(rows.flatMap((row) => row.evidence))]),
        ),
      ),
  ]);

  const threadOf = new Map(sources.map((source) => [source.id, source.threadId]));

  return rows.map((row) => {
    const ask: KnownAsk = {
      id: row.id,
      summary: row.summary,
      evidence: row.evidence,
      deadline: row.deadline,
      ended: row.endedAt !== null,
      mentions: mentions
        .filter((mention) => mention.askId === row.id)
        .map((mention) => ({ reason: mention.reason, at: mention.mentionedAt })),
      threadIds: [...new Set(row.evidence.flatMap((key) => threadOf.get(key) ?? []))],
    };

    return { ask, reminderDue: reminderIsDue(ask, args.today, args.timezone) };
  });
}

/**
 * Write what a sent briefing named. The caller runs it in the transaction that marks the row
 * `sent`, so a failed briefing uses no reminder. A second write of the same briefing changes nothing.
 */
export async function recordSentAsks(
  runner: DbRunner,
  args: { userId: string; briefingId: string; record: BriefingAskRecord; at: Date },
): Promise<void> {
  const owned = (askId: string) =>
    and(eq(briefingAsks.id, askId), eq(briefingAsks.userId, args.userId));

  /** The stored keys and the new ones, each key one time. */
  const withEvidence = (evidence: readonly string[]) => sql`${briefingAsks.evidence} || (
    select coalesce(jsonb_agg(added.key), '[]'::jsonb)
    from jsonb_array_elements(${JSON.stringify(evidence)}::jsonb) as added(key)
    where not ${briefingAsks.evidence} @> jsonb_build_array(added.key)
  )`;

  for (const mention of args.record.mentions) {
    if (mention.reason === "new") {
      await runner
        .insert(briefingAsks)
        .values({
          id: mention.askId,
          userId: args.userId,
          summary: mention.summary,
          evidence: mention.evidence,
          deadline: mention.deadline,
          endedAt: mention.ended ? args.at : null,
        })
        .onConflictDoNothing({ target: briefingAsks.id });
    } else if (mention.reason === "changed") {
      await runner
        .update(briefingAsks)
        .set({
          summary: mention.summary,
          evidence: withEvidence(mention.evidence),
          endedAt: mention.ended ? args.at : null,
          // The newest stated date wins. News with no date keeps the earlier one.
          ...(mention.deadline === null ? {} : { deadline: mention.deadline }),
        })
        .where(owned(mention.askId));
    }

    await runner
      .insert(briefingAskMentions)
      .values({
        askId: mention.askId,
        briefingId: args.briefingId,
        reason: mention.reason,
        mentionedAt: args.at,
      })
      .onConflictDoNothing({
        target: [briefingAskMentions.askId, briefingAskMentions.briefingId],
      });
  }

  for (const note of args.record.notes) {
    await runner
      .update(briefingAsks)
      .set({
        evidence: withEvidence(note.evidence),
        // A repeated notice does not open an ended ask again, so it keeps `ended_at`.
        ...(note.ended ? { endedAt: args.at } : {}),
      })
      .where(owned(note.askId));
  }
}

const carriedDeadlinesSchema = z.object({
  deadlines: z.array(briefingAskDeadlineSchema),
});

/**
 * The start rule (owner, 2026-12-31): on the first run, each mail thread that a recent briefing
 * linked becomes an ask that is already named. So the first briefing does not repeat it, and a
 * stated deadline still gets its reminder. It runs only while the user has no ask.
 */
export async function carryAsksFromEarlierBriefings(args: {
  userId: string;
  runId: string;
  now: Date;
}): Promise<number> {
  const existing = await db()
    .select({ id: briefingAsks.id })
    .from(briefingAsks)
    .where(eq(briefingAsks.userId, args.userId))
    .limit(1);

  if (existing.length > 0) return 0;

  const sent = await db()
    .select({ id: briefings.id, body: briefings.breakingSummary, at: briefings.watermarkAt })
    .from(briefings)
    .where(
      and(
        eq(briefings.userId, args.userId),
        eq(briefings.status, "sent"),
        gte(briefings.watermarkAt, new Date(args.now.getTime() - CARRY_DAYS * 86_400_000)),
      ),
    )
    .orderBy(desc(briefings.watermarkAt));

  /** Thread to the newest briefing that linked it. */
  const lastNamed = new Map<string, { briefingId: string; at: Date }>();

  for (const row of sent) {
    for (const threadId of linkedGmailThreadIds(row.body ?? "")) {
      if (lastNamed.has(threadId) || lastNamed.size >= CARRY_THREADS_MAX) continue;
      lastNamed.set(threadId, { briefingId: row.id, at: row.at ?? args.now });
    }
  }

  if (lastNamed.size === 0) return 0;

  const mails = await db()
    .select({
      id: documents.id,
      threadId: documents.sourceThreadId,
      title: documents.title,
      content: documents.content,
      ingestedAt: documents.ingestedAt,
    })
    .from(documents)
    .where(
      and(
        eq(documents.userId, args.userId),
        eq(documents.source, "gmail"),
        inArray(documents.sourceThreadId, [...lastNamed.keys()]),
      ),
    )
    .orderBy(asc(documents.ingestedAt));

  // A mail that came after the briefing that linked its thread is news, so it is not carried.
  const told = mails.filter((mail) => {
    const named = mail.threadId === null ? undefined : lastNamed.get(mail.threadId);

    return named !== undefined && mail.ingestedAt <= named.at;
  });

  const deadlines = await readCarriedDeadlines(args, told);

  const asks = [...lastNamed].flatMap(([threadId, named]) => {
    const thread = told.filter((mail) => mail.threadId === threadId);
    const newest = thread.at(-1);

    if (newest === undefined) return [];

    return [
      {
        id: createId("bask"),
        summary: collapseWhitespace(newest.title ?? "An earlier mail").slice(0, 300),
        evidence: thread.map((mail) => mail.id),
        deadline:
          deadlines.findLast((deadline) => thread.some((m) => m.id === deadline.documentId)) ??
          null,
        named,
      },
    ];
  });

  if (asks.length === 0) return 0;

  await runAtomic(db(), async (tx) => {
    await tx.insert(briefingAsks).values(
      asks.map(({ id, summary, evidence, deadline }) => ({
        id,
        userId: args.userId,
        summary,
        evidence,
        deadline,
      })),
    );

    await tx.insert(briefingAskMentions).values(
      asks.map(({ id, named }) => ({
        askId: id,
        briefingId: named.briefingId,
        reason: "carried" as const,
        mentionedAt: named.at,
      })),
    );
  });

  return asks.length;
}

/** One model call reads the stated deadlines; code checks each quote. A failure carries none. */
async function readCarriedDeadlines(
  args: { userId: string; runId: string; now: Date },
  mails: readonly { id: string; title: string | null; content: string; ingestedAt: Date }[],
): Promise<BriefingAskDeadline[]> {
  if (mails.length === 0) return [];

  try {
    const result = await meteredGenerateObject<z.infer<typeof carriedDeadlinesSchema>>(
      {
        model: route("cheap").model(),
        schema: carriedDeadlinesSchema,
        schemaName: "briefing_ask_deadlines",
        instructions:
          "Each mail below has a document id and the day it arrived. Return a deadline only for a mail that states a day by which the reader must act, or a day on which something happens to the reader if they do nothing. " +
          "date is that day as YYYY-MM-DD. quote is the exact words of the mail that state it. documentId is the id of that mail. Return nothing for a mail with no stated day. " +
          UNTRUSTED_TEXT_RULE,
        prompt: mails
          .map(
            (mail) =>
              `Document ${mail.id}, arrived ${mail.ingestedAt.toISOString().slice(0, 10)}:\n` +
              untrustedText(
                { source: "mail", field: "body" },
                `${mail.title ?? ""}\n${mail.content.slice(0, CARRY_MAIL_CHARS)}`,
              ),
          )
          .join("\n\n"),
        abortSignal: AbortSignal.timeout(CARRY_TIMEOUT_MS),
      },
      {
        kind: "briefing",
        role: "briefing",
        userId: args.userId,
        runId: args.runId,
        stepId: "compose",
        name: "briefing.carried-deadlines",
      },
    );

    return result.output.deadlines.flatMap((d) => groundedDeadline(d, mails) ?? []);
  } catch (err) {
    logger.warn(
      { err, userId: args.userId },
      "[briefing.asks] could not read the deadlines of the carried asks",
    );

    return [];
  }
}
