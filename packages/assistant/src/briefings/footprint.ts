import {
  assertNever,
  briefingFootprintVerdictSchema,
  type BriefingFootprintVerdict,
} from "@alfred/contracts";
import { logger } from "@alfred/logging";
import { z } from "zod";
import {
  footprintBroadcastIdentity,
  readFootprintBroadcastHeaders,
  readFootprints,
  type FootprintAnswer,
  type FootprintAsk,
  type FootprintMailHeader,
} from "@alfred/assistant/knowledge/footprint";

/**
 * The briefing's read of the footprint projection (ADR-0135 slice 2). The digest hands over the
 * window's priority mail; this module asks the projection about each one that is the provider's
 * own broadcast, and answers with a verdict and its evidence per document. A fault degrades to no
 * verdict, and a mail with no verdict keeps today's weight: the demotion bar is positive sight,
 * never "we couldn't look".
 */

/**
 * The most provider broadcasts one gather weighs. A bound on the fold's database work, not a
 * relevance rule: a mail past the cap keeps today's weight, the fail-open direction.
 */
export const BRIEFING_FOOTPRINT_QUERIES_MAX = 8;

/** The most row references one verdict's evidence summary cites. The counts stay whole. */
export const BRIEFING_FOOTPRINT_EVIDENCE_REFS_MAX = 8;

const countSchema = z.number().int().nonnegative();

/**
 * The evidence a weighed verdict carries in the run state and the audit log (ADR-0135 D5: each
 * demotion carries its evidence). Bounded and redacted (ADR-0038): hit counts per store, opaque
 * row ids, and the corpus coverage of a negative. Never an account label, an object title, a
 * URL, a key value, or a matched domain: those are the user's private content.
 */
export const briefingFootprintEvidenceSchema = z
  .object({
    connections: countSchema,
    objects: countSchema,
    mail: countSchema,
    outbound: countSchema,
    /** Opaque ids of the cited rows: an object id, or a mail's document id. */
    refs: z
      .array(
        z.object({ store: z.enum(["object", "mail", "outbound"]), id: z.string().min(1) }).strict(),
      )
      .max(BRIEFING_FOOTPRINT_EVIDENCE_REFS_MAX),
    /** The absence proof of a confident negative: what the corpus legs read and checked. */
    coverage: z
      .object({
        lookbackDays: countSchema,
        threadsRead: countSchema,
        unreadMail: countSchema,
        nominated: countSchema,
        mailsChecked: countSchema,
        outboundNominated: countSchema,
        outboundChecked: countSchema,
        outboundUnidentifiable: countSchema,
      })
      .strict()
      .optional(),
  })
  .strict();

export type BriefingFootprintEvidence = z.infer<typeof briefingFootprintEvidenceSchema>;

/** One weighed broadcast: the verdict and the evidence it stands on. */
export const briefingFootprintWeighSchema = z
  .object({
    verdict: briefingFootprintVerdictSchema,
    evidence: briefingFootprintEvidenceSchema,
  })
  .strict();

export type BriefingFootprintWeigh = z.infer<typeof briefingFootprintWeighSchema>;

/**
 * A weigh as the run state stores it. A run persisted before the evidence field stored the
 * bare verdict, so the bare verdict still parses, into a weigh with no evidence.
 */
export const storedFootprintWeighSchema = z.union([
  briefingFootprintWeighSchema,
  briefingFootprintVerdictSchema.transform((verdict) => ({ verdict })),
]);

/**
 * The morning gate's treatment of one weighed broadcast (decision D4): only a confident
 * `not-in-footprint` is wallpaper, so only it leaves the demand scoring. An `unknown` keeps
 * today's weight with softened wording, and an `in-footprint` keeps it unconditionally.
 */
export function demotesBroadcast(verdict: BriefingFootprintVerdict): boolean {
  return verdict === "not-in-footprint";
}

/**
 * The demand items for the morning gate (ADR-0064), with the footprint treatment applied: a
 * confidently demoted broadcast cannot justify a send by itself, so it cannot make the morning
 * demand and cannot set the top band. An item without a verdict keeps its weight.
 */
export function demandItemsOf<
  Item extends { readonly footprint?: BriefingFootprintVerdict | undefined },
>(items: readonly Item[]): Item[] {
  return items.filter((item) => item.footprint === undefined || !demotesBroadcast(item.footprint));
}

/** One window mail the projection may weigh. */
export interface BroadcastCandidateMail {
  readonly documentId: string;
  readonly subject: string | null;
  /** The raw From header. */
  readonly from: string | null;
  /** The mail's decoded content. Its links name the notice's subject, never the provider. */
  readonly content: string;
}

/**
 * Weigh the window's broadcast candidates (decision D2). The broadcast-identity rule picks the
 * candidates — sender-side proof: a bulk or automation header in the stored mail, and the
 * sender's registrable domain as the provider — and the fold answers per mail, never per
 * provider, because each notice's named scope is its own. One header read and one batched
 * footprint read answer every candidate.
 */
export async function readBriefingFootprintVerdicts(args: {
  userId: string;
  items: readonly BroadcastCandidateMail[];
  /** The read instant; the corpus window ends here. */
  at: Date;
  /** The gather's abort. An abort rejects the weigh, so a cancelled gather stops here. */
  signal: AbortSignal;
}): Promise<ReadonlyMap<string, BriefingFootprintWeigh>> {
  if (args.items.length === 0) return new Map();

  // The sender-side proof lives in the stored headers. A read fault keeps every mail's weight:
  // without the headers no mail has proof, and the fail-open direction is no demotion.
  let headers: ReadonlyMap<string, readonly FootprintMailHeader[]>;

  try {
    headers = await readFootprintBroadcastHeaders({
      userId: args.userId,
      documentIds: args.items.map((item) => item.documentId),
    });
  } catch (err) {
    if (args.signal.aborted) throw err;

    logger.warn({ err, count: args.items.length }, "footprint: the broadcast headers read failed");

    return new Map();
  }

  args.signal.throwIfAborted();

  // One identity parse per mail: the class test and the query come from the same read.
  const candidates = args.items.flatMap((item) => {
    const identity = footprintBroadcastIdentity({
      from: item.from,
      headers: headers.get(item.documentId) ?? null,
    });

    return identity === null ? [] : [{ item, identity }];
  });

  if (candidates.length > BRIEFING_FOOTPRINT_QUERIES_MAX) {
    logger.warn(
      { count: candidates.length, cap: BRIEFING_FOOTPRINT_QUERIES_MAX },
      "footprint: more broadcast candidates than the weigh cap; the rest keep today's weight",
    );
  }

  const asks = candidates.slice(0, BRIEFING_FOOTPRINT_QUERIES_MAX).map(
    ({ item, identity }): FootprintAsk => ({
      key: item.documentId,
      query: { slug: identity.slug, domains: identity.domains },
      notice: { subject: item.subject, content: item.content, sender: item.from },
    }),
  );

  const weighs = new Map<string, BriefingFootprintWeigh>();

  if (asks.length === 0) return weighs;

  let answers: ReadonlyMap<string, FootprintAnswer>;

  try {
    answers = await readFootprints({
      userId: args.userId,
      asks,
      at: args.at,
      abortSignal: args.signal,
    });
  } catch (err) {
    // The gather's abort ends the gather, so it propagates.
    if (args.signal.aborted) throw err;

    // readFootprints degrades per leg and never throws by design; a fault here keeps every
    // mail's weight, so a transient store fault cannot demote a broadcast.
    logger.warn({ err, count: asks.length }, "footprint: the weigh read failed");

    return weighs;
  }

  for (const ask of asks) {
    const answer = answers.get(ask.key);

    if (answer === undefined) continue;

    const weigh = { verdict: answer.verdict, evidence: summarizeFootprintEvidence(answer) };

    weighs.set(ask.key, weigh);

    logger.info(
      { documentId: ask.key, slug: ask.query.slug, ...weigh },
      "footprint: weighed a provider broadcast",
    );
  }

  return weighs;
}

/**
 * The bounded, redacted summary of one answer's evidence (ADR-0038): counts per store, the
 * first opaque row ids, and the corpus coverage. The full evidence stays in the reader.
 */
export function summarizeFootprintEvidence(answer: FootprintAnswer): BriefingFootprintEvidence {
  const summary: BriefingFootprintEvidence = {
    connections: 0,
    objects: 0,
    mail: 0,
    outbound: 0,
    refs: [],
  };

  const refs: BriefingFootprintEvidence["refs"][number][] = [];

  for (const item of answer.evidence) {
    switch (item.store) {
      case "connection":
        summary.connections++;
        break;
      case "object":
        summary.objects++;
        refs.push({ store: "object", id: item.hit.objectId });
        break;
      case "mail":
        summary.mail++;
        refs.push({ store: "mail", id: item.hit.documentId });
        break;
      case "outbound":
        summary.outbound++;
        refs.push({ store: "outbound", id: item.hit.documentId });
        break;
      case "corpus":
        summary.coverage = {
          lookbackDays: item.lookbackDays,
          threadsRead: item.threadsRead,
          unreadMail: item.unreadMail,
          nominated: item.nominated,
          mailsChecked: item.mailsChecked,
          outboundNominated: item.outboundNominated,
          outboundChecked: item.outboundChecked,
          outboundUnidentifiable: item.outboundUnidentifiable,
        };
        break;
      default:
        return assertNever(item, "footprint evidence store");
    }
  }

  return { ...summary, refs: refs.slice(0, BRIEFING_FOOTPRINT_EVIDENCE_REFS_MAX) };
}
