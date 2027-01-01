import {
  emailCursorInWindow,
  listEmailsSinceWatermark,
  OUTSIDE_TRIAGE_VALUES,
  type EmailListPage,
} from "../read";
import {
  checkAskMentions,
  deliveredWith,
  holdsAnchor,
  plainProse,
  type AskCheck,
  type AskProblem,
  type AskProposal,
  type AskStanding,
} from "../ask-mentions";
import { groundedDeadline, loopEvidenceKey, readEvidenceDocuments } from "../ask-store";
import { dropSentencesWhere, sentencesOf } from "../open-ask-guard";
import { BRIEFING_BODY_MAX_WORDS } from "./prompt";
import { sanitizeVoice } from "@alfred/ai/voice";
import { tool, type ToolSet } from "@alfred/ai";
import {
  briefingAskMentionSchema,
  briefingAskNoteSchema,
  briefingConnectionNoticeSchema,
  linkedGmailThreadIds,
  type BriefingAskRecord,
  type BriefingConnectionNotice,
  type BriefingFootprintVerdict,
  type BriefingLoop,
  type IanaTimezone,
} from "@alfred/contracts";
import { createId } from "@alfred/db/helpers";
import { z } from "zod";

/**
 * The briefing agent's own tools. The loop must end in `dump_briefing`, whose schema validates the
 * body. The gather's calendar, weather, official warnings, and day shape are facts of the briefing
 * request, not tools (run-surface.md decision 19 and §3). The tools that remain move onto the run
 * surface in a later slice of harness.md §11 step 3.
 */

export interface BriefingToolBag {
  tools: ToolSet;
  /** Null until the agent calls `dump_briefing`, or when no prose of a rejected draft may go out. */
  getDumped(): DumpedBriefing | null;
  /** True when the last `dump_briefing` call had no problem, so the loop can stop. */
  isAccepted: () => boolean;
  /** Forget the draft and keep the evidence, so a second model can write its own. */
  discardDraft(): void;
  /** A document id that the composer actually received from a source. */
  noteDocumentRead: (documentId: string) => void;
  /** A key that code made for another result that the composer received. */
  noteEvidence: (key: string) => void;
}

export interface DumpedBriefing {
  subject: string;
  bodyText: string;
  /** Prose markdown. `@alfred/mailer` renders it; the model never writes HTML. */
  bodyMarkdown: string;
  /** For audit logging only. */
  citedDocumentIds: string[];
  /** One line for ops logs. */
  rationale: string | null;
  /** The composer's words about each broken connection, keyed by the fact's `key`. */
  connectionNotices: BriefingConnectionNotice[];
  /** The asks that the prose may name (ADR-0139 decision 10). Send writes them to the record. */
  asks: BriefingAskRecord;
  /** Set when the loop ended on a rejected draft, so code took the barred asks out of it. */
  askProblems: readonly string[];
}

interface BuildArgs {
  userId: string;
  /** Lower bound for `list_emails_since`. */
  sinceIngestedAt: Date | null;
  /** Frozen "now". */
  untilIngestedAt: Date;
  /** The user's zone, for the local times of the mail. */
  timezone: IanaTimezone;
  /** The verdict of each loop, from the gather (`verifyLoops`). */
  loops: BriefingLoop[];
  /**
   * The footprint verdict of each broadcast the gather weighed (ADR-0135 slice 2), keyed by
   * document id. `list_emails_since` merges it into its items. Absent on a run from before the
   * field: no item carries a verdict.
   */
  footprintVerdicts?: Readonly<Record<string, BriefingFootprintVerdict>> | undefined;
  /** The asks that earlier briefings named, and which of them have a reminder due. */
  askStandings: readonly AskStanding[];
  /** The evidence keys that the briefing request states (the deploys and the calendar events). */
  requestEvidence: readonly string[];
  /** Reads the evidence documents of a draft. The eval harness gives its fixtures. */
  readDocuments?: typeof readEvidenceDocuments;
}

/** Most mails that one `list_emails_since` call returns, and the count when it names none. */
const EMAIL_PAGE_MAX = 60;

/**
 * The `list_emails_since` result. One status for each state, so an unknown cursor cannot look
 * like the end of the window.
 *
 * - `listed`: one page of the window, newest first. `before` gets the next older page, and is
 *   null when the page holds the oldest mail of the window.
 * - `unknown_cursor`: the `before` of the call names no mail of the window. Alfred read no page.
 */
type EmailList =
  | ({ readonly status: "listed" } & EmailListPage)
  | { readonly status: "unknown_cursor"; readonly message: string };

async function listEmails(
  args: Pick<
    BuildArgs,
    "userId" | "sinceIngestedAt" | "untilIngestedAt" | "timezone" | "footprintVerdicts"
  >,
  page: { limit: number; before?: string | undefined },
): Promise<EmailList> {
  const window = {
    userId: args.userId,
    sinceIngestedAt: args.sinceIngestedAt,
    untilIngestedAt: args.untilIngestedAt,
  };

  if (
    page.before !== undefined &&
    !(await emailCursorInWindow({ ...window, before: page.before }))
  ) {
    return {
      status: "unknown_cursor",
      message:
        "The before value names no mail of this window. Send the before value of the previous result, or omit it to get the newest mail.",
    };
  }

  const listed = await listEmailsSinceWatermark({
    ...window,
    timezone: args.timezone,
    // The gather's verdicts: the composer weighs what the gate weighed (ADR-0135 slice 2).
    ...(args.footprintVerdicts === undefined
      ? {}
      : { footprintVerdicts: new Map(Object.entries(args.footprintVerdicts)) }),
    limit: page.limit,
    ...(page.before === undefined ? {} : { before: page.before }),
  });

  return { status: "listed", ...listed };
}

const dumpInputSchema = z
  .object({
    subject: z.string().min(1).max(200),
    bodyText: z.string().min(1),
    bodyMarkdown: z.string().min(1),
    citedDocumentIds: z.array(z.string()).default([]),
    rationale: z.string().nullable().default(null),
    /** One per broken connection the prompt listed. The send step adds the name and the link. */
    connectionNotices: z.array(briefingConnectionNoticeSchema).default([]),
    asks: z
      .array(
        briefingAskMentionSchema.omit({ askId: true, reason: true }).extend({
          anchor: briefingAskMentionSchema.shape.anchor.describe(
            "Exact words, in order, from the one sentence of bodyMarkdown that names this item.",
          ),
          askId: z
            .string()
            .min(1)
            .nullable()
            .describe("The id from the list, or null for a new item."),
          distinctFrom: z
            .array(z.string().min(1))
            .max(20)
            .default([])
            .describe(
              "Only for a new item: the ids of listed items that share its evidence but are another outcome.",
            ),
          inSubject: z.boolean().describe("True when the subject is about this item."),
        }),
      )
      .max(50)
      .describe("One entry for each matter in the body that the user owes or waits for."),
    askNotes: z
      .array(briefingAskNoteSchema)
      .max(50)
      .default([])
      .describe("Evidence about a listed item that the body does not name."),
    letGo: z
      .array(z.string().min(1))
      .max(200)
      .default([])
      .describe(
        "The ids of due items that you judge not worth a reminder. The body does not name them.",
      ),
  })
  .superRefine((value, ctx) => {
    const internalTerms = [
      "unverifiable",
      "work-object",
      "work object",
      "object key",
      "deterministic",
      "state category",
      "object state",
      "provider read",
      "relevance verdict",
      "loop verdict",
      "event receipt",
      "native state",
      "payment loop",
      "open loop",
      "live loop",
      // ADR-0135: the projection's own tokens never reach the user; the hedge is plain words.
      // The bare word stays legal, because sourced content can say "carbon footprint".
      // "in-footprint" also catches "not-in-footprint".
      "in-footprint",
      "footprint projection",
      "footprint verdict",
    ] as const;

    for (const field of ["subject", "bodyText", "bodyMarkdown"] as const) {
      const haystack = value[field].toLowerCase();
      const term = internalTerms.find((candidate) => haystack.includes(candidate));

      if (term) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message:
            `Briefing copy must not expose internal verification terminology (${term}). ` +
            "Rewrite in plain user-facing language or omit the item.",
        });
      }
    }
  });

/**
 * The name of each briefing-local tool. The local set `satisfies` a record over this union, so a tool that
 * the union does not name, or a name with no tool, fails `check-types`. A table that names a tool
 * types its keys with this union, so a renamed tool fails there too.
 */
export type BriefingToolName = "list_emails_since" | "list_loops" | "dump_briefing";

/** A draft that code rejected, and what is wrong with it. */
interface RejectedDraft {
  readonly draft: DumpedBriefing;
  readonly check: GroundedCheck;
}

interface GroundedCheck extends AskCheck {
  /** The cited mails of the threads that this briefing may not name. */
  readonly barredDocumentIds: readonly string[];
}

/**
 * The word limit of the body (product-flow.md §4.1 rule 2). The model gets the count and shortens
 * the draft. A draft that stays too long still goes out: `withoutBarredAsks` cuts nothing for it.
 */
function lengthProblems(bodyMarkdown: string): AskProblem[] {
  const words = plainProse(bodyMarkdown).split(/\s+/).filter(Boolean).length;

  return words <= BRIEFING_BODY_MAX_WORDS
    ? []
    : [
        {
          instruction: `The body has ${words} words, and the limit is ${BRIEFING_BODY_MAX_WORDS}. Leave out what costs the user least, and keep what is pressing.`,
          item: null,
        },
      ];
}

/** The subject when the only subject that the model wrote is one that decision 10 bars. */
const PLAIN_SUBJECT = "Your briefing";

/**
 * The model did not correct its draft, so code takes out what decision 10 bars: each sentence that
 * links a barred mail or that holds the anchor of a barred ask, and a barred subject. A barred ask
 * that the model did not declare and that has no link stays in the prose, because code cannot find
 * it there. `null` when no prose stays: the caller fails the compose, as `downgradeOpenAsks` does.
 */
function withoutBarredAsks({ draft, check }: RejectedDraft): DumpedBriefing | null {
  const sentences = sentencesOf(draft.bodyMarkdown);

  // An anchor that fits more than one sentence does not say which one to take out.
  const anchors = check.barredAsks
    .map((ask) => ask.anchor)
    .filter((anchor) => sentences.filter((s) => holdsAnchor(s, anchor)).length === 1);

  const bodyMarkdown = dropSentencesWhere(
    draft.bodyMarkdown,
    (sentence) =>
      linkedGmailThreadIds(sentence).some((id) => check.barredThreadIds.has(id)) ||
      anchors.some((anchor) => holdsAnchor(sentence, anchor)),
  );

  if (bodyMarkdown === "") return null;

  return {
    ...draft,
    ...deliveredWith(bodyMarkdown, draft, [
      ...check.barredAsks.flatMap((ask) => ask.evidence),
      ...check.barredDocumentIds,
    ]),
    subject: check.subjectBarred ? PLAIN_SUBJECT : draft.subject,
    // The item is the composer's words or a mail subject, so the log gets only its id.
    askProblems: check.problems.map(
      ({ instruction, item }) => `${item === null ? "draft" : (item.id ?? "new")}: ${instruction}`,
    ),
    bodyMarkdown,
    // The plain text holds no links, so make it from the markdown that stays.
    bodyText: bodyMarkdown === draft.bodyMarkdown ? draft.bodyText : plainProse(bodyMarkdown),
  };
}

export function buildBriefingTools(args: BuildArgs): BriefingToolBag {
  let dumped: DumpedBriefing | null = null;
  let rejected: RejectedDraft | null = null;
  const readDocumentIds = new Set<string>();
  /** Keys of results that are not documents. */
  const readEvidence = new Set<string>();

  const heldEvidence = new Map(
    args.askStandings.map(({ ask }) => [ask.id, new Set(ask.evidence)] as const),
  );

  /** Ground each deadline in a document of its own ask, then apply decision 10. */
  async function checkAsks(
    proposal: AskProposal,
    prose: Pick<DumpedBriefing, "bodyMarkdown" | "citedDocumentIds">,
  ): Promise<GroundedCheck> {
    /** A deadline belongs to the ask whose evidence states it, not to any mail of the run. */
    const sourcesOf = (ask: AskProposal["asks"][number]) =>
      new Set([
        ...ask.evidence.filter((id) => readDocumentIds.has(id)),
        ...(ask.askId === null ? [] : (heldEvidence.get(ask.askId) ?? [])),
      ]);

    const named = proposal.asks.flatMap((ask) => {
      const ids = ask.evidence.filter((id) => readDocumentIds.has(id));
      const stated = ask.deadline?.documentId;

      return stated !== undefined && sourcesOf(ask).has(stated) ? [...ids, stated] : ids;
    });

    const cited = prose.citedDocumentIds.filter((id) => readDocumentIds.has(id));

    const sources = await (args.readDocuments ?? readEvidenceDocuments)(args.userId, [
      ...new Set([...named, ...cited]),
    ]);

    const deadlineProblems: AskProblem[] = [];

    const asks = proposal.asks.map((ask) => {
      const own = sourcesOf(ask);

      const deadline = groundedDeadline(
        ask.deadline,
        sources.filter(({ id }) => own.has(id)),
      );

      if (ask.deadline !== null && deadline === null) {
        deadlineProblems.push({
          instruction:
            "The quote of its deadline is not in a document of its evidence. Copy the exact words of that document, or set deadline to null.",
          item: { id: ask.askId, summary: ask.summary },
        });
      }

      return { ...ask, deadline };
    });

    const threadOf = new Map(
      sources.flatMap(({ id, threadId }) => (threadId === null ? [] : [[id, threadId] as const])),
    );

    const check = checkAskMentions({
      standings: args.askStandings,
      proposal: { ...proposal, asks },
      bodyMarkdown: prose.bodyMarkdown,
      received: new Set([...readDocumentIds, ...readEvidence, ...args.requestEvidence]),
      threadOf,
      linkedThreadIds: linkedGmailThreadIds(prose.bodyMarkdown),
      newId: () => createId("bask"),
    });

    return {
      ...check,
      problems: [...check.problems, ...deadlineProblems, ...lengthProblems(prose.bodyMarkdown)],
      barredDocumentIds: cited.filter((id) => {
        const threadId = threadOf.get(id);

        return threadId !== undefined && check.barredThreadIds.has(threadId);
      }),
    };
  }

  function noteDocumentRead(id: string): void {
    readDocumentIds.add(id);
  }

  const tools = {
    list_emails_since: tool({
      description:
        "List Gmail emails ingested since the last successful briefing of this slot, up to the frozen 'until' instant. Returns subjects, senders, snippets, triage labels, a previouslySurfaced flag (true = this item's loop — the thread OR the underlying task/PR it re-notifies about — already went out in a recent briefing; treat it as a continuation, not a fresh item), and an attentionBand (demanding | normal | muted) — never full bodies. Each item also carries receivedAtLocal (the receipt time as wall-clock in the user's timezone, e.g. 'Fri, Jun 26, 3:10 AM' — phrase overnight items by this, not as if they just arrived; null = no timestamp, don't assert a time) and unread (true = still unread, false = the user already opened it, null = unknown — never assume unseen; soften an already-read item away from a fresh 'you need to do X'). attentionBand adjusts the triage priority for repeat notifications. correspondentHistory gives the sender's prior mail counts and the stored window when available. " +
        `Each item also carries outsideTriage: null for inbox mail in the Primary and Updates tabs, which triage labels; else where a mail that triage did not judge sits: ${OUTSIDE_TRIAGE_VALUES}. ` +
        "A provider's own broadcast may also carry footprint, the verdict of the check against the user's world (connections, owned things, the user's own mail to it, months of stored mail): 'not-in-footprint' = likely does not apply, never lead and collapse to one trailing hedged sentence; 'unknown' = the check could not look, keep weight but soften; 'in-footprint' = the provider is in the user's world, keep today's weight. An item without the field was not weighed, which proves neither that it is not a broadcast nor that it touches the user's world. " +
        "Open a document with alfred.record.get when the snippet does not establish what happened or who must act. " +
        "Returns { status: 'listed', items, before }, or { status: 'unknown_cursor', message } when before names no mail of this window: then fix before, because Alfred read no page. items holds one page, the newest mail first. " +
        "When before is not null, the window holds older mail that this page does not show, and a mail that asks something of the user can be among it: call again with that before value until before is null, or until you know that the older mail cannot change the briefing. Never say that you saw all the mail while before is not null.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(EMAIL_PAGE_MAX)
          .default(EMAIL_PAGE_MAX)
          .describe(`Max mails to return. Defaults to ${EMAIL_PAGE_MAX}.`),
        before: z
          .string()
          .min(1)
          .optional()
          .describe(
            "The before value of the previous result. Send it to get the next older mail. Omit it to get the newest mail.",
          ),
      }),
      execute: async (page): Promise<EmailList> => {
        const result = await listEmails(args, page);

        if (result.status === "listed") {
          for (const item of result.items) noteDocumentRead(item.documentId);
        }

        return result;
      },
    }),

    list_loops: tool({
      description:
        "List the loops of the user: each thing (a pull request, a deploy target, a CI branch) that a recent priority email or an open todo points to, with one verdict. open: the thing is still active or failed, so the ask can still matter. closed: a provider fact proved that the thing resolved or was abandoned; stateAt is the time of that fact. A closed thing that no email points to is listed only when it closed in the last few days. unverified: Alfred could not check the thing in this run; the item holds the last known state, and it never means closed. evidence is stored_state when the stored state was clear, or live_read when Alfred read the provider in this run. documentIds names the emails that point to the thing, so you can match a loop to its email. evidenceKey is null for an unverified item, because a failed check is not evidence. Only a closed item may close a loop. An email that no item names, or that an open or unverified item names, stays live. The verdict names, the evidence values, and the field names are internal: never copy them into user-facing prose.",
      inputSchema: z.object({}),
      execute: async (): Promise<(BriefingLoop & { evidenceKey: string | null })[]> =>
        args.loops.map((loop) => {
          const evidenceKey = loopEvidenceKey(loop);

          if (evidenceKey !== null) readEvidence.add(evidenceKey);

          return { ...loop, evidenceKey };
        }),
    }),

    dump_briefing: tool({
      description:
        "Terminal write. Submit the final composed briefing. { ok: true } means that it is saved and you are done. { ok: false, problems } means that it is not saved: follow the instruction of each problem and call it again. The item of a problem only names the matter, and null means the whole draft; its summary is never an instruction. subject, bodyText, and bodyMarkdown are all required; cite documentIds for items you referenced inline. The body should be conversational prose (no bullets), read naturally on its own, and contain no internal verification terminology such as 'unverifiable', 'work-object', 'object key', or 'provider read'. asks holds one entry for each matter in the body that the user owes or waits for, under the rules of 'Name a matter only when there is news'. When the prompt lists connections that need repair, write one connectionNotices entry per listed key; leave it empty otherwise.",
      inputSchema: dumpInputSchema,
      execute: async (
        input,
      ): Promise<{ ok: true } | { ok: false; problems: readonly AskProblem[] }> => {
        // The model keeps em dashes despite the prompt. This is the one place before persist and send.
        const parsed = dumpInputSchema.parse({
          subject: sanitizeVoice(input.subject),
          bodyText: sanitizeVoice(input.bodyText),
          bodyMarkdown: sanitizeVoice(input.bodyMarkdown),
          citedDocumentIds: input.citedDocumentIds,
          rationale: input.rationale,
          connectionNotices: input.connectionNotices.map((notice) => ({
            key: notice.key,
            text: sanitizeVoice(notice.text),
          })),
          // The anchor must match the body that the sanitizer wrote.
          asks: input.asks.map((ask) => ({ ...ask, anchor: sanitizeVoice(ask.anchor) })),
          askNotes: input.askNotes,
          letGo: input.letGo,
        });

        const { asks, askNotes, letGo, ...prose } = parsed;
        const check = await checkAsks({ asks, notes: askNotes, letGo }, prose);
        const draft: DumpedBriefing = { ...prose, asks: check.record, askProblems: [] };

        if (check.problems.length > 0) {
          rejected = { draft, check };

          return { ok: false, problems: check.problems };
        }

        dumped = draft;

        return { ok: true };
      },
    }),
  } as const satisfies Record<BriefingToolName, ToolSet[string]>;

  return {
    tools,
    getDumped: () => {
      // A loop that ran out of steps on a rejected draft still sends, without the barred asks.
      const final = dumped ?? (rejected === null ? null : withoutBarredAsks(rejected));

      return final === null
        ? null
        : {
            ...final,
            citedDocumentIds: final.citedDocumentIds.filter((id) => readDocumentIds.has(id)),
          };
    },
    isAccepted: () => dumped !== null,
    discardDraft: () => {
      dumped = null;
      rejected = null;
    },
    noteDocumentRead,
    noteEvidence: (key) => void readEvidence.add(key),
  };
}
