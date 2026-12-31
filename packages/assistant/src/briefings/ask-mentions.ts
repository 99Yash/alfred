/**
 * When a briefing may name an ask (ADR-0139 decision 10). Pure rules: the composer proposes the
 * asks that its prose names, and this file decides which ones may stay.
 */

import type {
  BriefingAskDeadline,
  BriefingAskMention,
  BriefingAskMentionReason,
  BriefingAskNote,
  BriefingAskRecord,
  IanaTimezone,
} from "@alfred/contracts";
import { addDays, inZone, isLocalDateKey, type LocalDateKey } from "@alfred/assistant/time";

/** The one reminder of a stated deadline comes in this many days before it. */
export const DEADLINE_REMINDER_DAYS = 2;

/** With no stated deadline, the last reminder comes this many days after the last news. */
export const NO_DEADLINE_REMINDER_DAYS = 3;

export interface AskMention {
  readonly reason: BriefingAskMentionReason;
  readonly at: Date;
}

/** An ask from the record, with each time that a sent briefing named it. */
export interface KnownAsk {
  readonly id: string;
  readonly summary: string;
  readonly evidence: readonly string[];
  readonly deadline: BriefingAskDeadline | null;
  readonly ended: boolean;
  readonly mentions: readonly AskMention[];
  /** The mail threads of its evidence, so a link in the prose finds the ask. */
  readonly threadIds: readonly string[];
}

/** What the record lets this briefing do with a known ask that has no news. */
export interface AskStanding {
  readonly ask: KnownAsk;
  readonly reminderDue: boolean;
}

/** An ask that the composer says its prose names. `askId` is null for a new one. */
interface ProposedAsk extends Omit<BriefingAskMention, "askId" | "reason"> {
  readonly askId: string | null;
  /** The subject line is about this ask. */
  readonly inSubject: boolean;
}

export interface AskProposal {
  readonly asks: readonly ProposedAsk[];
  readonly notes: readonly BriefingAskNote[];
}

export interface AskCheckInput {
  readonly standings: readonly AskStanding[];
  readonly proposal: AskProposal;
  /** Every evidence key that a source gave to this run. */
  readonly received: ReadonlySet<string>;
  /** The mail thread of each evidence document. */
  readonly threadOf: ReadonlyMap<string, string>;
  /** The mail threads that the body links. */
  readonly linkedThreadIds: readonly string[];
  /** The id for a new ask. */
  readonly newId: () => string;
}

export interface AskCheck {
  /** Only what the decision permits. */
  readonly record: BriefingAskRecord;
  /** What the composer must change, in words for the composer. */
  readonly problems: readonly string[];
  /** Linked threads that this briefing may not name. */
  readonly barredThreadIds: ReadonlySet<string>;
  /** The subject names an ask with no news, or one that may not be named at all. */
  readonly subjectBarred: boolean;
}

/** True when the one reminder of the ask is due on `today`, the user's local day. */
export function reminderIsDue(
  ask: Pick<KnownAsk, "deadline" | "ended" | "mentions">,
  today: LocalDateKey,
  timezone: IanaTimezone,
): boolean {
  if (ask.ended) return false;

  const zone = inZone(timezone);
  const days = ask.mentions.map((mention) => ({ ...mention, day: zone.day(mention.at) }));

  if (ask.deadline !== null) {
    const { date } = ask.deadline;

    if (!isLocalDateKey(date) || today > date) return false;
    const opens = addDays(date, -DEADLINE_REMINDER_DAYS);

    // Any mention in the last days is the reminder, also the first one. A carried mention is not:
    // the start rule keeps the reminder of a stated deadline.
    return today >= opens && !days.some((m) => m.reason !== "carried" && m.day >= opens);
  }

  const last = days.toSorted((a, b) => a.at.getTime() - b.at.getTime()).at(-1);

  if (last === undefined || last.reason === "reminder" || last.reason === "carried") return false;

  return today >= addDays(last.day, NO_DEADLINE_REMINDER_DAYS);
}

/**
 * Keep the proposed asks that decision 10 permits, and say what is wrong with the others. Code
 * owns the count and the evidence. The composer judges only if new evidence changes the ask: it
 * proposes the ask when it does, and writes a note when a notice only repeats.
 */
export function checkAskMentions(input: AskCheckInput): AskCheck {
  const known = new Map(input.standings.map((standing) => [standing.ask.id, standing]));
  const problems: string[] = [];
  const mentions: BriefingAskMention[] = [];
  const allowedThreadIds = new Set<string>();
  let subjectBarred = false;

  const freshOf = (evidence: readonly string[], held: readonly string[]) =>
    [...new Set(evidence)].filter((key) => input.received.has(key) && !held.includes(key));

  for (const { inSubject, askId, ...proposed } of input.proposal.asks) {
    const standing = askId === null ? undefined : known.get(askId);

    const problem = (words: string) => {
      problems.push(`"${proposed.summary}": ${words}`);
      subjectBarred ||= inSubject;
    };

    if (askId !== null && standing === undefined) {
      problem(`no item has the id ${askId}. Use an id from the list, or null for a new item.`);
      continue;
    }

    if (askId !== null && mentions.some((mention) => mention.askId === askId)) {
      problem(`the id ${askId} is in asks two times. Write one entry for it.`);
      continue;
    }

    const evidence = freshOf(proposed.evidence, standing?.ask.evidence ?? []);

    if (standing === undefined) {
      const owner = input.standings.find(({ ask }) =>
        proposed.evidence.some((key) => ask.evidence.includes(key)),
      );

      if (owner !== undefined) {
        problem(`its evidence belongs to the item ${owner.ask.id}. Use that id.`);
        continue;
      }

      if (evidence.length === 0) {
        problem("its evidence is not from a source that you read in this run.");
        continue;
      }
    }

    const reason =
      standing === undefined
        ? "new"
        : evidence.length > 0
          ? "changed"
          : standing.reminderDue
            ? "reminder"
            : null;

    if (reason === null) {
      problem(
        "an earlier briefing told the user this, and no new evidence changes it. Take it out of the body and the subject.",
      );
      continue;
    }

    if (reason === "reminder" && inSubject) {
      problem("this is a reminder with no news, so it cannot be the subject.");
    }

    mentions.push({ ...proposed, askId: askId ?? input.newId(), reason, evidence });

    for (const threadId of standing?.ask.threadIds ?? []) allowedThreadIds.add(threadId);

    for (const key of evidence) {
      const threadId = input.threadOf.get(key);

      if (threadId !== undefined) allowedThreadIds.add(threadId);
    }
  }

  const barredThreadIds = new Set<string>();

  for (const threadId of new Set(input.linkedThreadIds)) {
    if (allowedThreadIds.has(threadId)) continue;
    const owner = input.standings.find(({ ask }) => ask.threadIds.includes(threadId));

    if (owner === undefined) continue;
    barredThreadIds.add(threadId);
    problems.push(
      `The body links the mail of the item ${owner.ask.id} ("${owner.ask.summary}"), and no permitted entry in asks names it. ` +
        `Add the entry if a reminder is due or new evidence changes it. If not, take it out of the body.`,
    );
  }

  const notes = input.proposal.notes.flatMap((note) => {
    const standing = known.get(note.askId);

    if (standing === undefined) return [];
    const evidence = freshOf(note.evidence, standing.ask.evidence);

    // An end needs new evidence: a guess must not stop a reminder.
    return evidence.length === 0 ? [] : [{ ...note, evidence }];
  });

  return { record: { mentions, notes }, problems, barredThreadIds, subjectBarred };
}
