import type { BriefingFootprintVerdict } from "@alfred/contracts";
import { logger } from "@alfred/logging";
import {
  footprintBroadcastIdentity,
  readFootprint,
  type FootprintAnswer,
} from "@alfred/assistant/knowledge/footprint";

/**
 * The briefing's read of the footprint projection (ADR-0135 slice 2). The digest hands over the
 * window's priority mail; this module asks the projection about each one that is the provider's
 * own broadcast, and answers with a verdict per document. A fault degrades to no verdict, and a
 * mail with no verdict keeps today's weight: the demotion bar is positive sight, never
 * "we couldn't look".
 */

/**
 * The most provider broadcasts one gather weighs. A bound on the fold's database work, not a
 * relevance rule: a mail past the cap keeps today's weight, the fail-open direction.
 */
export const BRIEFING_FOOTPRINT_QUERIES_MAX = 8;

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
  /** The mail's decoded content, the surface its identity links sit on. */
  readonly content: string;
}

/**
 * Weigh the window's broadcast candidates (decision D2). The broadcast-identity rule picks the
 * candidates — the provider's own mail, sender riding its own links — and the fold answers per
 * mail, never per provider, because each notice's named scope is its own.
 */
export async function readBriefingFootprintVerdicts(args: {
  userId: string;
  items: readonly BroadcastCandidateMail[];
  /** The read instant; the corpus window ends here. */
  at: Date;
}): Promise<ReadonlyMap<string, BriefingFootprintVerdict>> {
  const verdicts = new Map<string, BriefingFootprintVerdict>();

  const candidates = args.items.filter(
    (item) => footprintBroadcastIdentity({ from: item.from, content: item.content }) !== null,
  );

  if (candidates.length > BRIEFING_FOOTPRINT_QUERIES_MAX) {
    logger.warn(
      { count: candidates.length, cap: BRIEFING_FOOTPRINT_QUERIES_MAX },
      "footprint: more broadcast candidates than the weigh cap; the rest keep today's weight",
    );
  }

  for (const item of candidates.slice(0, BRIEFING_FOOTPRINT_QUERIES_MAX)) {
    const identity = footprintBroadcastIdentity({ from: item.from, content: item.content });

    if (identity === null) continue;

    try {
      const answer = await readFootprint({
        userId: args.userId,
        at: args.at,
        query: { slug: identity.slug, domains: identity.domains },
        notice: { subject: item.subject, content: item.content, sender: item.from },
      });

      verdicts.set(item.documentId, answer.verdict);

      logVerdict({ documentId: item.documentId, senderDomain: identity.senderDomain, answer });
    } catch (err) {
      // readFootprint degrades per leg and never throws by design; a fault here keeps the
      // mail's weight, so a transient store fault cannot demote a broadcast.
      logger.warn({ err, documentId: item.documentId }, "footprint: the weigh read failed");
    }
  }

  return verdicts;
}

/** The weigh's audit line: the verdict and the evidence it stands on (decision D5). */
function logVerdict(args: {
  documentId: string;
  senderDomain: string;
  answer: FootprintAnswer;
}): void {
  logger.info(
    {
      documentId: args.documentId,
      senderDomain: args.senderDomain,
      verdict: args.answer.verdict,
      evidence: args.answer.evidence,
    },
    "footprint: weighed a provider broadcast",
  );
}
