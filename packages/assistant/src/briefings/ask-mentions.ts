/**
 * When a briefing may name an ask (ADR-0139 decision 10). Pure rules: the composer proposes the
 * asks that its prose names, and this file decides which ones may stay.
 */

import {
  assertNever,
  collapseWhitespace,
  type BriefingAskDeadline,
  type BriefingAskMention,
  type BriefingAskMentionReason,
  type BriefingAskNote,
  type BriefingAskRecord,
  type IanaTimezone,
} from "@alfred/contracts";
import { addDays, inZone, isLocalDateKey, type LocalDateKey } from "@alfred/assistant/time";
import { sentencesOf } from "./open-ask-guard";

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
  /** Known asks that share evidence with a new one, and that the composer judged to be other outcomes. */
  readonly distinctFrom: readonly string[];
  /** The subject line is about this ask. */
  readonly inSubject: boolean;
}

export interface AskProposal {
  readonly asks: readonly ProposedAsk[];
  readonly notes: readonly BriefingAskNote[];
  /** Due asks that the composer judged not worth a reminder. */
  readonly letGo: readonly string[];
}

export interface AskCheckInput {
  readonly standings: readonly AskStanding[];
  readonly proposal: AskProposal;
  /** The prose that the anchors of the asks point to. */
  readonly bodyMarkdown: string;
  /** Every evidence key that a source gave to this run. */
  readonly received: ReadonlySet<string>;
  /** The mail thread of each evidence document. */
  readonly threadOf: ReadonlyMap<string, string>;
  /** The mail threads that the body links. */
  readonly linkedThreadIds: readonly string[];
  /** The id for a new ask. */
  readonly newId: () => string;
}

/**
 * What the composer must change. The instruction is code text. The item holds the composer's own
 * words or a mail subject, so it stays in its own field (docs/theory/untrusted-text.md rule 6).
 */
export interface AskProblem {
  readonly instruction: string;
  /** Null when the problem is about the whole draft. */
  readonly item: { readonly id: string | null; readonly summary: string } | null;
}

export interface AskCheck {
  /** Only what the decision permits. */
  readonly record: BriefingAskRecord;
  readonly problems: readonly AskProblem[];
  /** Linked threads that this briefing may not name. */
  readonly barredThreadIds: ReadonlySet<string>;
  /** The proposed asks that this briefing may not name. */
  readonly barredAsks: readonly Pick<BriefingAskMention, "anchor" | "evidence">[];
  /** The subject names an ask with no news, or one that may not be named at all. */
  readonly subjectBarred: boolean;
}

/** Markdown as the reader sees it: a link is its label, and no mark shows. */
export function plainProse(markdown: string): string {
  return markdown.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*\*/g, "");
}

/** True when the sentence holds the words of the anchor. */
export function holdsAnchor(sentence: string, anchor: string): boolean {
  const words = (text: string) => collapseWhitespace(plainProse(text)).trim().toLowerCase();
  const wanted = words(anchor);

  return wanted !== "" && words(sentence).includes(wanted);
}

/** What a briefing says that it told the user: its asks, and the mails that it cites. */
export interface ToldContent {
  readonly asks: BriefingAskRecord;
  readonly citedDocumentIds: string[];
}

/**
 * The asks and the citations that the final body still carries. The sentence is the unit of each
 * removal, so an ask whose sentence went is not a mention, and its documents are not cited: the next
 * briefing can then tell the user. `removed` holds evidence that is known to have left the body.
 */
export function deliveredWith(
  bodyMarkdown: string,
  draft: ToldContent,
  removed: Iterable<string> = [],
): ToldContent {
  const sentences = sentencesOf(bodyMarkdown);

  const isNamed = (mention: BriefingAskMention) =>
    sentences.some((sentence) => holdsAnchor(sentence, mention.anchor));

  const mentions = draft.asks.mentions.filter(isNamed);
  const kept = new Set(mentions.flatMap((mention) => mention.evidence));

  const gone = new Set([
    ...removed,
    ...draft.asks.mentions.filter((mention) => !isNamed(mention)).flatMap((m) => m.evidence),
  ]);

  return {
    asks: { ...draft.asks, mentions },
    citedDocumentIds: draft.citedDocumentIds.filter((id) => kept.has(id) || !gone.has(id)),
  };
}

/**
 * True when the record still permits each ask of a saved draft. Another briefing can send between
 * the compose and the send of this one, and use its reminder or tell its news.
 */
export function asksStillHold(
  record: BriefingAskRecord,
  standings: readonly AskStanding[],
): boolean {
  const known = new Map(standings.map((standing) => [standing.ask.id, standing]));
  const told = new Set(standings.flatMap(({ ask }) => ask.evidence));

  return record.mentions.every((mention) => {
    const standing = known.get(mention.askId);

    switch (mention.reason) {
      case "new":
        return standing === undefined && mention.evidence.some((key) => !told.has(key));
      case "changed":
        return (
          standing !== undefined &&
          mention.evidence.some((key) => !standing.ask.evidence.includes(key))
        );
      case "reminder":
        return standing?.reminderDue === true;
      default:
        return assertNever(mention.reason, "ask mention reason");
    }
  });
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

    // The day of the deadline itself also counts, for a user who got no briefing in the two days
    // before it. Any mention in the last days is the reminder, also the first one. A carried mention is not:
    // the start rule keeps the reminder of a stated deadline.
    return today >= opens && !days.some((m) => m.reason !== "carried" && m.day >= opens);
  }

  const last = days.toSorted((a, b) => a.at.getTime() - b.at.getTime()).at(-1);

  if (last === undefined || last.reason === "reminder" || last.reason === "carried") return false;

  return today >= addDays(last.day, NO_DEADLINE_REMINDER_DAYS);
}

/** Each note, one time for each ask. The same ask can get a second notice and then its end. */
function mergeNotes(notes: readonly BriefingAskNote[]): BriefingAskNote[] {
  const byAsk = new Map<string, BriefingAskNote>();

  for (const note of notes) {
    const earlier = byAsk.get(note.askId);

    byAsk.set(note.askId, {
      askId: note.askId,
      evidence: [...new Set([...(earlier?.evidence ?? []), ...note.evidence])],
      ended: note.ended || earlier?.ended === true,
    });
  }

  return [...byAsk.values()];
}

/**
 * Keep the proposed asks that decision 10 permits, and say what is wrong with the others. Code
 * owns the count and the evidence. The composer judges only if new evidence changes the ask: it
 * proposes the ask when it does, and writes a note when a notice only repeats.
 */
export function checkAskMentions(input: AskCheckInput): AskCheck {
  const known = new Map(input.standings.map((standing) => [standing.ask.id, standing]));
  const told = new Set(input.standings.flatMap(({ ask }) => ask.evidence));
  const sentences = sentencesOf(input.bodyMarkdown);
  const problems: AskProblem[] = [];
  const mentions: BriefingAskMention[] = [];
  const barredAsks: Pick<BriefingAskMention, "anchor" | "evidence">[] = [];
  const allowedThreadIds = new Set<string>();
  let subjectBarred = false;

  const receivedOf = (evidence: readonly string[]) =>
    [...new Set(evidence)].filter((key) => input.received.has(key));

  for (const { inSubject, distinctFrom, askId, ...proposed } of input.proposal.asks) {
    const standing = askId === null ? undefined : known.get(askId);

    const problem = (instruction: string) => {
      problems.push({ instruction, item: { id: askId, summary: proposed.summary } });
    };

    /** The body may not name this ask, so the fallback takes its sentence out. */
    const bar = (instruction: string) => {
      problem(instruction);
      barredAsks.push({ anchor: proposed.anchor, evidence: proposed.evidence });
      subjectBarred ||= inSubject;
    };

    if (askId !== null && standing === undefined) {
      bar("No item has this id. Use an id from the list, or null for a new item.");
      continue;
    }

    if (askId !== null && mentions.some((mention) => mention.askId === askId)) {
      problem("This id is in asks two times. Write one entry for it.");
      continue;
    }

    const received = receivedOf(proposed.evidence);
    const held = standing === undefined ? told : new Set(standing.ask.evidence);
    const fresh = received.filter((key) => !held.has(key));

    if (standing === undefined) {
      // One mail can ask for two outcomes, so shared evidence is only a candidate match. The
      // composer judges it, and new evidence must still support the second outcome.
      const owner = input.standings.find(
        ({ ask }) =>
          !distinctFrom.includes(ask.id) && proposed.evidence.some((k) => ask.evidence.includes(k)),
      );

      if (owner !== undefined) {
        bar(
          `Its evidence belongs to the item ${owner.ask.id}. If it is the same outcome, use that id. ` +
            `If it is another outcome and new evidence shows it, put ${owner.ask.id} in distinctFrom.`,
        );
        continue;
      }

      if (fresh.length === 0) {
        bar("None of its evidence is new and from a source that you read in this run.");
        continue;
      }
    }

    const reason =
      standing === undefined
        ? "new"
        : fresh.length > 0
          ? "changed"
          : standing.reminderDue
            ? "reminder"
            : null;

    if (reason === null) {
      bar(
        "An earlier briefing told the user this, and no new evidence changes it. Take it out of the body and the subject.",
      );
      continue;
    }

    if (reason === "reminder" && inSubject) {
      problem("This is a reminder with no news, so it cannot be the subject.");
      subjectBarred = true;
    }

    if (!sentences.some((sentence) => holdsAnchor(sentence, proposed.anchor))) {
      problem(
        "Its anchor is not in one sentence of bodyMarkdown. Copy exact words from the sentence that names it, or name it in the body.",
      );
    }

    mentions.push({
      ...proposed,
      askId: askId ?? input.newId(),
      reason,
      evidence: reason === "new" ? received : fresh,
    });

    for (const threadId of standing?.ask.threadIds ?? []) allowedThreadIds.add(threadId);

    for (const key of received) {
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
    problems.push({
      instruction:
        "The body links the mail of this item, and no permitted entry in asks names it. " +
        "Add the entry if a reminder is due or new evidence changes it. If not, take it out of the body.",
      item: { id: owner.ask.id, summary: owner.ask.summary },
    });
  }

  const notes = mergeNotes(input.proposal.notes).flatMap((note) => {
    const standing = known.get(note.askId);

    if (standing === undefined) return [];

    if (mentions.some((mention) => mention.askId === note.askId)) {
      problems.push({
        instruction: "This item is in asks and in askNotes. Write it in one of them.",
        item: { id: note.askId, summary: standing.ask.summary },
      });

      return [];
    }

    const evidence = receivedOf(note.evidence).filter(
      (key) => !standing.ask.evidence.includes(key),
    );

    // An end needs new evidence: a guess must not stop a reminder.
    return evidence.length === 0 ? [] : [{ ...note, evidence }];
  });

  // The composer judges if a due ask is worth its one reminder. It must say so: an ask that it only
  // forgot would pass its deadline with no word.
  const letGo: string[] = [];

  for (const { ask, reminderDue } of input.standings) {
    if (!reminderDue) continue;

    if (input.proposal.asks.some(({ askId }) => askId === ask.id)) continue;

    if (notes.some((note) => note.askId === ask.id && note.ended)) continue;

    if (input.proposal.letGo.includes(ask.id)) {
      letGo.push(ask.id);
      continue;
    }

    problems.push({
      instruction:
        "A reminder is due for this item, and the draft does not account for it. If silence costs the user something real, add one short reminder to the body and declare it in asks. " +
        "If not, put its id in letGo. If evidence of this run shows that the matter ended, put that evidence in askNotes with ended true.",
      item: { id: ask.id, summary: ask.summary },
    });
  }

  return {
    record: { mentions, notes, letGo },
    problems,
    barredThreadIds,
    barredAsks,
    subjectBarred,
  };
}
