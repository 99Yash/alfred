import {
  emailCursorInWindow,
  listEmailsSinceWatermark,
  OUTSIDE_TRIAGE_VALUES,
  type EmailListPage,
} from "../read";
import {
  checkAskMentions,
  type AskCheck,
  type AskProposal,
  type AskStanding,
} from "../ask-mentions";
import { groundedDeadline, loopEvidenceKey, readEvidenceDocuments } from "../ask-store";
import { dropSentencesWhere } from "../open-ask-guard";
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
  /** Null until the agent calls `dump_briefing`. */
  getDumped(): DumpedBriefing | null;
  /** A document id that the composer actually received from a source. */
  noteDocumentRead: (documentId: string) => void;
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
  /** The evidence keys that the briefing request states (the deploys of the day shape). */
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
          askId: z
            .string()
            .min(1)
            .nullable()
            .describe("The id from the list, or null for a new item."),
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

/** A draft that the mention limit rejected, and what is wrong with it. */
interface RejectedDraft {
  readonly draft: DumpedBriefing;
  readonly check: AskCheck;
}

/** The subject when the only subject that the model wrote is one that decision 10 bars. */
const PLAIN_SUBJECT = "Your briefing";

/**
 * The model did not correct its draft, so code takes out what decision 10 bars: each sentence that
 * links a barred mail, and a barred subject. A barred ask with no link stays in the prose, because
 * code cannot find it there.
 */
function withoutBarredAsks({ draft, check }: RejectedDraft): DumpedBriefing {
  const askProblems = check.problems;
  const subject = check.subjectBarred ? PLAIN_SUBJECT : draft.subject;

  if (check.barredThreadIds.size === 0) return { ...draft, subject, askProblems };

  const bodyMarkdown = dropSentencesWhere(draft.bodyMarkdown, (sentence) =>
    linkedGmailThreadIds(sentence).some((id) => check.barredThreadIds.has(id)),
  );

  return {
    ...draft,
    subject,
    askProblems,
    bodyMarkdown,
    // The plain text holds no links, so make it from the markdown that stays.
    bodyText: bodyMarkdown.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*\*/g, ""),
  };
}

export function buildBriefingTools(args: BuildArgs): BriefingToolBag {
  let dumped: DumpedBriefing | null = null;
  let rejected: RejectedDraft | null = null;
  const readDocumentIds = new Set<string>();

  /** Ground each deadline in its document, then apply decision 10. */
  async function checkAsks(proposal: AskProposal, bodyMarkdown: string): Promise<AskCheck> {
    const received = new Set([
      ...readDocumentIds,
      ...args.requestEvidence,
      ...args.loops.map(loopEvidenceKey),
    ]);

    const named = proposal.asks.flatMap((ask) => [
      ...ask.evidence,
      ...(ask.deadline === null ? [] : [ask.deadline.documentId]),
    ]);

    const sources = await (args.readDocuments ?? readEvidenceDocuments)(
      args.userId,
      [...new Set(named)].filter((id) => readDocumentIds.has(id)),
    );

    return checkAskMentions({
      standings: args.askStandings,
      proposal: {
        ...proposal,
        asks: proposal.asks.map((ask) => ({
          ...ask,
          deadline: groundedDeadline(ask.deadline, sources),
        })),
      },
      received,
      threadOf: new Map(
        sources.flatMap(({ id, threadId }) => (threadId === null ? [] : [[id, threadId]])),
      ),
      linkedThreadIds: linkedGmailThreadIds(bodyMarkdown),
      newId: () => createId("bask"),
    });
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
        "List the loops of the user: each thing (a pull request, a deploy target, a CI branch) that a recent priority email or an open todo points to, with one verdict. open: the thing is still active or failed, so the ask can still matter. closed: a provider fact proved that the thing resolved or was abandoned; stateAt is the time of that fact. A closed thing that no email points to is listed only when it closed in the last few days. unverified: Alfred could not check the thing in this run; the item holds the last known state, and it never means closed. evidence is stored_state when the stored state was clear, or live_read when Alfred read the provider in this run. documentIds names the emails that point to the thing, so you can match a loop to its email. Only a closed item may close a loop. An email that no item names, or that an open or unverified item names, stays live. The verdict names, the evidence values, and the field names are internal: never copy them into user-facing prose.",
      inputSchema: z.object({}),
      execute: async (): Promise<(BriefingLoop & { evidenceKey: string })[]> =>
        args.loops.map((loop) => ({ ...loop, evidenceKey: loopEvidenceKey(loop) })),
    }),

    dump_briefing: tool({
      description:
        "Terminal write. Submit the final composed briefing. { ok: true } means that it is saved and you are done. { ok: false, problems } means that it is not saved: correct each problem and call it again. subject, bodyText, and bodyMarkdown are all required; cite documentIds for items you referenced inline. The body should be conversational prose (no bullets), read naturally on its own, and contain no internal verification terminology such as 'unverifiable', 'work-object', 'object key', or 'provider read'. asks holds one entry for each matter in the body that the user owes or waits for, under the rules of 'Name a matter only when there is news'. When the prompt lists connections that need repair, write one connectionNotices entry per listed key; leave it empty otherwise.",
      inputSchema: dumpInputSchema,
      execute: async (
        input,
      ): Promise<{ ok: true } | { ok: false; problems: readonly string[] }> => {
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
          asks: input.asks,
          askNotes: input.askNotes,
        });

        const { asks, askNotes, ...prose } = parsed;
        const check = await checkAsks({ asks, notes: askNotes }, prose.bodyMarkdown);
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
    noteDocumentRead,
  };
}
