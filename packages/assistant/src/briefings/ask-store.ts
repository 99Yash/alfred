/** The record of the asks that sent briefings named (ADR-0139 decision 10). */

import { meteredGenerateObject, route, untrustedText, UNTRUSTED_TEXT_RULE } from "@alfred/ai";
import {
  BRIEFING_ASK_SUMMARY_MAX,
  briefingAskDeadlineSchema,
  collapseWhitespace,
  decodeHtmlEntities,
  linkedGmailThreadIds,
  type BriefingAskDeadline,
  type BriefingAskRecord,
  type BriefingLoop,
  type CalendarContribution,
  type DayShape,
  type IanaTimezone,
} from "@alfred/contracts";
import { db, type DbTransaction } from "@alfred/db";
import { sha256Canonical } from "@alfred/db/hash";
import { createId, runAtomic, type DbRunner } from "@alfred/db/helpers";
import {
  briefingAskLedgers,
  briefingAskMentions,
  briefingAsks,
  briefings,
  documents,
  type BriefingAskRow,
  type NewBriefingAsk,
} from "@alfred/db/schemas";
import { logger } from "@alfred/logging";
import { and, asc, desc, eq, getTableColumns, gte, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { formatDay, inZone, type LocalDateKey } from "@alfred/assistant/time";
import { asksStillHold, reminderIsDue, type AskStanding, type KnownAsk } from "./ask-mentions";

/** How far back the start rule reads the sent briefings. */
const CARRY_DAYS = 14;

/** The most threads that the start rule carries. */
const CARRY_THREADS_MAX = 40;

/** The newest mails of each thread that the deadline call reads, and the text of each one. */
const CARRY_MAILS_PER_THREAD = 2;

const CARRY_MAIL_CHARS = 3_000;

const CARRY_TIMEOUT_MS = 90_000;

/**
 * The evidence key of a loop, or null when the check failed: a failed read is not evidence. The key
 * is a hash, because a URL or a title is outside text. It holds the state and the time of the change
 * to it, so a pull request that reopens is new evidence, and a second read of the same state is not.
 */
export function loopEvidenceKey(loop: BriefingLoop): string | null {
  if (loop.verdict === "unverified") return null;

  return `loop:${sha256Canonical({
    source: loop.source.kind === "integration" ? loop.source.slug : loop.source.serverId,
    kind: loop.kind,
    thing: loop.url ?? loop.title ?? loop.documentIds,
    state: loop.stateCategory,
    stateAt: loop.stateAt,
  })}`;
}

/** The evidence key of a deploy target. A new deployment is new evidence. */
export function deployEvidenceKey(deploy: NonNullable<DayShape["deploys"]>[number]): string {
  return `deploy:${sha256Canonical({
    provider: deploy.provider,
    target: deploy.targetKey,
    attempt: deploy.attemptId,
    status: deploy.status,
  })}`;
}

/** The evidence key of a calendar event. A new time is new evidence. */
export function calendarEvidenceKey(event: CalendarContribution["events"][number]): string {
  return `meeting:${sha256Canonical({ id: event.eventId, start: event.start, end: event.end })}`;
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

/**
 * The deadline, only when the named document holds the quote. It proves that the source has these
 * words, not that the model understood the day from them.
 */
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

/**
 * Each ask of the record, and if its one reminder is due on the day of this briefing. It reads the
 * full record: the check of a draft needs each ask, and only the request has a size limit.
 */
export async function readAskStandings(args: {
  userId: string;
  /** The briefing that reads. Its own claim on a reminder does not stop it. */
  briefingId: string;
  today: LocalDateKey;
  timezone: IanaTimezone;
  exec: DbRunner;
}): Promise<AskStanding[]> {
  const rows = await args.exec
    .select()
    .from(briefingAsks)
    .where(eq(briefingAsks.userId, args.userId))
    .orderBy(asc(briefingAsks.createdAt), asc(briefingAsks.id));

  if (rows.length === 0) return [];

  const claimants = [...new Set(rows.flatMap((row) => row.reminderBriefingId ?? []))];

  const mentions = await args.exec
    .select()
    .from(briefingAskMentions)
    .where(
      inArray(
        briefingAskMentions.askId,
        rows.map((row) => row.id),
      ),
    )
    .orderBy(asc(briefingAskMentions.mentionedAt));

  const sources = await args.exec
    .select({ id: documents.id, threadId: documents.sourceThreadId })
    .from(documents)
    .where(
      and(
        eq(documents.userId, args.userId),
        inArray(documents.id, [...new Set(rows.flatMap((row) => row.evidence))]),
      ),
    );

  const claims =
    claimants.length === 0
      ? []
      : await args.exec
          .select({ id: briefings.id, status: briefings.status, day: briefings.briefingDate })
          .from(briefings)
          .where(inArray(briefings.id, claimants));

  // A failed briefing used no reminder. An unsent one of an earlier day will not send any more.
  const live = new Set(
    claims
      .filter(
        ({ id, status, day }) =>
          id !== args.briefingId &&
          (status === "sent" || (status !== "failed" && day >= args.today)),
      )
      .map(({ id }) => id),
  );

  const threadOf = new Map(sources.map((source) => [source.id, source.threadId]));
  const mentionsOf = Map.groupBy(mentions, (mention) => mention.askId);

  return rows.map((row) => {
    const ask: KnownAsk = {
      id: row.id,
      summary: row.summary,
      evidence: row.evidence,
      deadline: row.deadline,
      ended: row.endedAt !== null,
      mentions: (mentionsOf.get(row.id) ?? []).map((mention) => ({
        reason: mention.reason,
        at: mention.mentionedAt,
      })),
      threadIds: [...new Set(row.evidence.flatMap((key) => threadOf.get(key) ?? []))],
    };

    const claimed = row.reminderBriefingId !== null && live.has(row.reminderBriefingId);

    return { ask, reminderDue: !claimed && reminderIsDue(ask, args.today, args.timezone) };
  });
}

interface DraftAsks {
  userId: string;
  briefingId: string;
  today: LocalDateKey;
  timezone: IanaTimezone;
  record: BriefingAskRecord;
}

/**
 * True when a saved draft may still go out: the record started before it was composed, and no other
 * briefing told its news or used its reminder since.
 */
export async function draftAsksHold(args: DraftAsks & { exec: DbRunner }): Promise<boolean> {
  if (args.record.mentions.length === 0) return true;

  const ledger = await args.exec
    .select({ userId: briefingAskLedgers.userId })
    .from(briefingAskLedgers)
    .where(eq(briefingAskLedgers.userId, args.userId))
    .for("update");

  return ledger.length > 0 && asksStillHold(args.record, await readAskStandings(args));
}

/**
 * Check the draft one last time and take its reminders, before the send. The ledger row is locked,
 * so two briefings cannot take one reminder. A failed briefing loses its claim (`readAskStandings`).
 */
export async function claimDraftAsks(args: DraftAsks): Promise<boolean> {
  return runAtomic(db(), async (tx) => {
    if (!(await draftAsksHold({ ...args, exec: tx }))) return false;

    const wanted = new Set([
      ...args.record.letGo,
      ...args.record.mentions.filter((m) => m.reason === "reminder").map((m) => m.askId),
    ]);

    if (wanted.size === 0) return true;

    // A reminder that another briefing already used is not due here, so its claim stays.
    const due = (await readAskStandings({ ...args, exec: tx }))
      .filter(({ ask, reminderDue }) => reminderDue && wanted.has(ask.id))
      .map(({ ask }) => ask.id);

    if (due.length > 0) {
      await tx
        .update(briefingAsks)
        .set({ reminderBriefingId: args.briefingId })
        .where(and(eq(briefingAsks.userId, args.userId), inArray(briefingAsks.id, due)));
    }

    return true;
  });
}

interface SentAsks {
  userId: string;
  briefingId: string;
  record: BriefingAskRecord;
  /** When the accepted send started. */
  sentAt: Date;
  /** The end of the window that the briefing covers. It orders the news. */
  asOf: Date;
}

/** The rows after the news of one sent briefing. */
function withNews(rows: readonly BriefingAskRow[], args: SentAsks): NewBriefingAsk[] {
  const byId = new Map<string, NewBriefingAsk>(rows.map((row) => [row.id, row]));
  const changed = new Map<string, NewBriefingAsk>();

  for (const mention of args.record.mentions) {
    const row = byId.get(mention.askId);
    const endedAt = mention.ended ? args.sentAt : null;

    if (mention.reason === "new" && row === undefined) {
      changed.set(mention.askId, {
        id: mention.askId,
        userId: args.userId,
        summary: mention.summary,
        evidence: mention.evidence,
        deadline: mention.deadline,
        endedAt,
        newsAsOf: args.asOf,
      });
    }

    if (mention.reason !== "changed" || row === undefined) continue;
    const evidence = [...new Set([...row.evidence, ...mention.evidence])];

    // A briefing that is sent late adds its evidence, and does not write over newer news.
    changed.set(
      mention.askId,
      args.asOf < row.newsAsOf
        ? { ...row, evidence }
        : {
            ...row,
            evidence,
            summary: mention.summary,
            // The newest stated date wins. News with no date keeps the earlier one.
            deadline: mention.deadline ?? row.deadline,
            endedAt,
            newsAsOf: args.asOf,
            reminderBriefingId: null,
          },
    );
  }

  for (const note of args.record.notes) {
    const row = byId.get(note.askId);

    if (row === undefined) continue;

    // A repeated notice does not open an ended ask again, so it keeps `endedAt`.
    changed.set(note.askId, {
      ...row,
      evidence: [...new Set([...row.evidence, ...note.evidence])],
      ...(note.ended && args.asOf >= row.newsAsOf ? { endedAt: args.sentAt } : {}),
    });
  }

  return [...changed.values()];
}

/**
 * Write what a sent briefing named. The caller runs it in the transaction that moves the row to
 * `sent`, and only when the row was not `sent` yet. So a failed briefing uses no reminder, and a
 * second write of the same briefing does nothing.
 */
export async function recordSentAsks(tx: DbTransaction, args: SentAsks): Promise<void> {
  const { mentions, notes } = args.record;
  const named = [...mentions, ...notes].map(({ askId }) => askId);

  if (named.length === 0) return;

  const rows = await tx
    .select()
    .from(briefingAsks)
    .where(and(eq(briefingAsks.userId, args.userId), inArray(briefingAsks.id, named)))
    .orderBy(asc(briefingAsks.id))
    .for("update");

  const next = withNews(rows, args);

  if (next.length > 0) {
    await tx
      .insert(briefingAsks)
      .values(next)
      .onConflictDoUpdate({
        target: briefingAsks.id,
        set: {
          summary: sql`excluded.summary`,
          evidence: sql`excluded.evidence`,
          deadline: sql`excluded.deadline`,
          endedAt: sql`excluded.ended_at`,
          newsAsOf: sql`excluded.news_as_of`,
          reminderBriefingId: sql`excluded.reminder_briefing_id`,
          updatedAt: new Date(),
        },
      });
  }

  const stored = new Set([...rows, ...next].map(({ id }) => id));
  const told = mentions.filter((mention) => stored.has(mention.askId));

  if (told.length === 0) return;

  await tx
    .insert(briefingAskMentions)
    .values(
      told.map((mention) => ({
        askId: mention.askId,
        briefingId: args.briefingId,
        reason: mention.reason,
        mentionedAt: args.sentAt,
      })),
    )
    .onConflictDoNothing({
      target: [briefingAskMentions.askId, briefingAskMentions.briefingId],
    });
}

interface StartArgs {
  userId: string;
  runId: string;
  now: Date;
  timezone: IanaTimezone;
}

/**
 * The start rule (owner, 2026-12-31): on the first run, each mail thread that a recent briefing
 * linked becomes an ask that is already named. So the first briefing does not repeat it, and a
 * stated deadline still gets its reminder. The ledger row says that the carry ran, also when it
 * found nothing. The deadlines are a second part: a failed read leaves them for the next compose.
 */
export async function startAskLedger(args: StartArgs): Promise<{ carried: number }> {
  const [ledger] = await db()
    .select()
    .from(briefingAskLedgers)
    .where(eq(briefingAskLedgers.userId, args.userId));

  const carried = ledger === undefined ? await carryAsksFromEarlierBriefings(args) : 0;

  if (ledger === undefined || ledger.deadlinesReadAt === null) await readCarriedDeadlines(args);

  return { carried };
}

const DAY_MS = 86_400_000;

const mailTime = (mail: { authoredAt: Date | null; ingestedAt: Date }) =>
  mail.authoredAt ?? mail.ingestedAt;

async function carryAsksFromEarlierBriefings(args: StartArgs): Promise<number> {
  const sent = await db()
    .select({ id: briefings.id, body: briefings.breakingSummary, at: briefings.watermarkAt })
    .from(briefings)
    .where(
      and(
        eq(briefings.userId, args.userId),
        eq(briefings.status, "sent"),
        gte(briefings.watermarkAt, new Date(args.now.getTime() - CARRY_DAYS * DAY_MS)),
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

  const mails =
    lastNamed.size === 0
      ? []
      : await db()
          .select({
            id: documents.id,
            threadId: documents.sourceThreadId,
            title: documents.title,
            authoredAt: documents.authoredAt,
            ingestedAt: documents.ingestedAt,
          })
          .from(documents)
          .where(
            and(
              eq(documents.userId, args.userId),
              eq(documents.source, "gmail"),
              inArray(documents.sourceThreadId, [...lastNamed.keys()]),
            ),
          );

  const asks = [...lastNamed].flatMap(([threadId, named]) => {
    // A mail that came after the briefing that linked its thread is news, so it is not carried.
    const told = mails
      .filter((mail) => mail.threadId === threadId && mail.ingestedAt <= named.at)
      .toSorted((a, b) => mailTime(a).getTime() - mailTime(b).getTime());

    const newest = told.at(-1);

    if (newest === undefined) return [];

    return [
      {
        id: createId("bask"),
        summary:
          collapseWhitespace(newest.title ?? "").slice(0, BRIEFING_ASK_SUMMARY_MAX) ||
          "An earlier mail",
        evidence: told.map((mail) => mail.id),
        named,
      },
    ];
  });

  return runAtomic(db(), async (tx) => {
    const started = await tx
      .insert(briefingAskLedgers)
      .values({ userId: args.userId })
      .onConflictDoNothing({ target: briefingAskLedgers.userId })
      .returning({ userId: briefingAskLedgers.userId });

    // Another first run carried the asks.
    if (started.length === 0 || asks.length === 0) return 0;

    await tx.insert(briefingAsks).values(
      asks.map(({ id, summary, evidence, named }) => ({
        id,
        userId: args.userId,
        summary,
        evidence,
        newsAsOf: named.at,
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

    return asks.length;
  });
}

/** Give each carried ask the deadline that its mail states. A failure changes nothing. */
async function readCarriedDeadlines(args: StartArgs): Promise<void> {
  const asks = await db()
    .select(getTableColumns(briefingAsks))
    .from(briefingAsks)
    .innerJoin(briefingAskMentions, eq(briefingAskMentions.askId, briefingAsks.id))
    .where(
      and(
        eq(briefingAsks.userId, args.userId),
        eq(briefingAskMentions.reason, "carried"),
        isNull(briefingAsks.deadline),
        isNull(briefingAsks.endedAt),
      ),
    );

  const wanted = asks.flatMap((ask) => ask.evidence.slice(-CARRY_MAILS_PER_THREAD));

  const mails =
    wanted.length === 0
      ? []
      : await db()
          .select({
            id: documents.id,
            title: documents.title,
            body: documents.content,
            authoredAt: documents.authoredAt,
            ingestedAt: documents.ingestedAt,
          })
          .from(documents)
          .where(and(eq(documents.userId, args.userId), inArray(documents.id, wanted)));

  const deadlines = await extractDeadlines(
    args,
    // The model sees the title too, so a quote from the title is a real quote.
    mails.map((mail) => ({
      id: mail.id,
      content: `${mail.title ?? ""}\n${mail.body}`,
      at: mailTime(mail),
    })),
  );

  if (deadlines === null) return;

  const byDocument = new Map(deadlines.map((deadline) => [deadline.documentId, deadline]));

  // The evidence is oldest first, so the newest mail that states a day gives the deadline.
  const dated = asks.flatMap((ask) => {
    const source = ask.evidence.findLast((id) => byDocument.has(id));
    const deadline = source === undefined ? undefined : byDocument.get(source);

    return deadline === undefined ? [] : [{ ...ask, deadline }];
  });

  await runAtomic(db(), async (tx) => {
    if (dated.length > 0) {
      await tx
        .insert(briefingAsks)
        .values(dated)
        .onConflictDoUpdate({
          target: briefingAsks.id,
          // News that came during the model call already set a newer deadline.
          set: {
            deadline: sql`coalesce(${briefingAsks.deadline}, excluded.deadline)`,
            updatedAt: new Date(),
          },
        });
    }

    await tx
      .update(briefingAskLedgers)
      .set({ deadlinesReadAt: new Date() })
      .where(eq(briefingAskLedgers.userId, args.userId));
  });
}

const carriedDeadlinesSchema = z.object({
  deadlines: z.array(briefingAskDeadlineSchema),
});

/** One model call reads the stated deadlines; code checks each quote. `null` when the call failed. */
async function extractDeadlines(
  args: StartArgs,
  mails: readonly { id: string; content: string; at: Date }[],
): Promise<BriefingAskDeadline[] | null> {
  if (mails.length === 0) return [];

  const zone = inZone(args.timezone);

  try {
    const result = await meteredGenerateObject<z.infer<typeof carriedDeadlinesSchema>>(
      {
        model: route("cheap").model(),
        schema: carriedDeadlinesSchema,
        schemaName: "briefing_ask_deadlines",
        instructions:
          "Each mail below has a document id and the day it arrived, in the reader's time zone. Return a deadline only for a mail that states a day by which the reader must act, or a day on which something happens to the reader if they do nothing. " +
          "date is that day as YYYY-MM-DD. quote is the exact words of the mail that state it. documentId is the id of that mail. Return at most one deadline for each mail, and nothing for a mail with no stated day. " +
          UNTRUSTED_TEXT_RULE,
        prompt: mails
          .map(
            (mail) =>
              `Document ${mail.id}, arrived ${formatDay(zone.day(mail.at), "long")} (${zone.day(mail.at)}):\n` +
              untrustedText(
                { source: "mail", field: "body" },
                mail.content.slice(0, CARRY_MAIL_CHARS),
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
      "[briefing.asks] could not read the deadlines of the carried asks; the next compose tries again",
    );

    return null;
  }
}
