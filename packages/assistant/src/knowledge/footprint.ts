/**
 * The footprint projection (ADR-0135): per provider, one query-time answer to "is this in
 * the user's world?". It folds three live stores — the integration connections (native
 * credentials and ready MCP connections), the `integration_objects` rows and keys, and the
 * triaged-mail corpus in a lookback window — into a three-state verdict with cited evidence.
 *
 * The verdict is never persisted. Positive footprint is durable truth owned by existing
 * domains; the negative is always an inference over what those stores hold today, so it is
 * recomputed as evidence arrives and never learned from itself (theory principle 5). A
 * positive stands on its own store's truth; a faulted or partial leg only ever holds the
 * negative back, so the demotion bar is positive sight, never "we couldn't look".
 *
 * The match is identity-keyed, never word-keyed (decision D3): a provider's identity is its
 * set of registrable domains (Public Suffix List, through `tldts`), and `isDomainOrSubdomain`
 * on a parsed sender domain, link host, or typed object row is the only match. A public
 * suffix (`co.uk`, `onrender.com`) never enters the set. The word a broadcast repeats is not
 * evidence — a personal project named "render" on Railway stays out of Render's footprint.
 */

import {
  builtInMCPProvidersOf,
  CATALOG_SLUGS,
  collectLinkParts,
  credentialProviderOf,
  credentialSatisfies,
  domainSchema,
  extractGmailDocumentBody,
  getObjectDef,
  gmailEmailMessagePayloadSchema,
  INTEGRATIONS,
  isCatalogSlug,
  isDomainOrSubdomain,
  isLiveProviderSlug,
  isObjectVocabulary,
  objectVocabularyOf,
  parseGmailDocumentMetadata,
  parseMailbox,
  type briefingFootprintVerdictSchema,
  type CatalogSlug,
  type IntegrationSlug,
} from "@alfred/contracts";
import { db, rowsFromExecute, type DbTransaction } from "@alfred/db";
import { gmailSentMessageSql, gmailSentUnknowableSql } from "@alfred/db/gmail-sent-mail";
import {
  documents,
  emailTriage,
  integrationCredentials,
  integrationObjectKeys,
  integrationObjects,
} from "@alfred/db/schemas";
import {
  proposeReconcileCandidates,
  readGmailMailSight,
  reconcileEvidence,
} from "@alfred/assistant/connections";
import {
  builtInEndpointHref,
  builtInProviderForEndpoint,
  listOwnedConnections,
} from "@alfred/assistant/connections/mcp";
import {
  extractMessageContent,
  extractMessageHtml,
  parseStoredGmailMessage,
} from "@alfred/integrations/google";
import { logger } from "@alfred/logging";
import { and, eq, gte, ilike, inArray, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import { getDomain } from "tldts";
import { z } from "zod";
import {
  gmailHeaderLookup,
  reduceGmailDocument,
  type GmailDocumentForReduction,
} from "./gmail-reducer";

/** How far back the triaged-mail corpus leg looks. "Months of mail", per decision D5. */
export const FOOTPRINT_LOOKBACK_DAYS = 90;

/**
 * The smallest searchable-triage count that makes a zero-hit corpus leg count as
 * looked-and-found-nothing. Measured 2026-11-26 against the production corpus (ADR-0135 D5
 * amendment): the 90-day window holds 2,115 triaged threads, about 23 a day, and the owner
 * accepted a floor of about half of it, so a thin or backfilling window stays unknown.
 */
export const FOOTPRINT_MIN_CORPUS_THREADS = 1_000;

/**
 * How many corpus nominations the reader confirms through the stored-message parse. The
 * prefilter is a substring scan; the cap bounds the parse work on a pathological corpus.
 * A nomination past the cap is uncovered, and an uncovered nomination withholds the
 * negative (decision D5 amendment).
 */
export const FOOTPRINT_CORPUS_CONFIRM_CAP = 25;

/**
 * The three states. Only a confident `not-in-footprint` may change a ranking. The contracts
 * schema owns the values, so the reader and the briefing carrier cannot drift apart.
 */
export type FootprintVerdict = z.infer<typeof briefingFootprintVerdictSchema>;

/**
 * One store leg's answer, each state its own value: a complete read with hits, a complete
 * read with nothing, or a read that faulted. A miss and a fault never share a shape, so the
 * fold can tell "looked and found nothing" from "could not look".
 */
export type FootprintLeg<Hit> =
  | { readonly status: "hit"; readonly hits: readonly Hit[] }
  | { readonly status: "empty" }
  | { readonly status: "unreadable" };

/** A connected account the fold matched on. */
export interface FootprintConnectionHit {
  readonly slug: IntegrationSlug;
  readonly account: string | null;
  /** A native credential row, or a ready MCP connection's endpoint (decision D3). */
  readonly via: "credential" | "mcp";
}

/** What admitted one object row: the typed provider, an identity value, or a named key. */
export type FootprintObjectMatch =
  | { readonly via: "provider"; readonly provider: string }
  | { readonly via: "identity"; readonly value: string; readonly domain: string }
  | { readonly via: "named-key"; readonly value: string };

/** An owned object (or one of its typed keys) the fold matched on, with what matched. */
export interface FootprintObjectHit {
  readonly objectId: string;
  readonly provider: string;
  readonly kind: string;
  readonly title: string | null;
  readonly url: string | null;
  /** Which key value or URL matched, and the matched domain. Never the row alone. */
  readonly matched: FootprintObjectMatch;
}

/**
 * A stored message of a triaged thread whose decoded mail touches the provider's domains without
 * being the provider's own.
 */
export interface FootprintMailHit {
  readonly documentId: string;
  readonly threadId: string | null;
  /** The query domain the match went through, in normalized form. */
  readonly matchedDomain: string;
  /** A link host on the provider's domains, or a whole-label mention in the decoded text. */
  readonly via: "link" | "mention";
}

/**
 * The user's own sent mail in the window, addressed to the provider's domains (ADR-0135 D5
 * amendment, slice 2; owner call 2026-11-27). The user's own act is durable truth, so it is
 * positive footprint evidence that holds a broadcast demotion back: the user wrote to the
 * provider, whatever the triaged corpus never says.
 */
export interface FootprintOutboundHit {
  readonly documentId: string;
  /** The recipient's domain that matched, in normalized form. */
  readonly matchedDomain: string;
}

/** The pure touch question the corpus reader asks of one mail's decoded identities. */
export interface FootprintMailTouchInput {
  /** The sender's parsed domain, or null when the header does not parse. */
  readonly senderDomain: string | null;
  /** Hosts of every link in the mail's full decoded body and its full HTML part. */
  readonly linkHosts: readonly string[];
  /** The subject and the full decoded body: the plain text a mention can sit in. */
  readonly text: string;
}

/** How one mail touches the provider's domains, when it may count as use evidence. */
export type FootprintMailTouch =
  | { readonly via: "link"; readonly domain: string }
  | { readonly via: "mention"; readonly domain: string };

/**
 * Whether one mail may count as use evidence, and through what (D5 amendment). The
 * broadcast-sender rule: the provider's own mail is the broadcast class itself, so a sender
 * on the provider's domains is never evidence, however many provider links it carries. A
 * person's or a third party's mail touching the provider's domains, through a link host or
 * a whole-label mention, is.
 */
export function footprintMailTouch(
  mail: FootprintMailTouchInput,
  domains: readonly string[],
): FootprintMailTouch | null {
  if (mail.senderDomain !== null && matchedDomain(mail.senderDomain, domains) !== null) return null;

  for (const host of mail.linkHosts) {
    const domain = matchedDomain(host, domains);

    if (domain !== null) return { via: "link", domain };
  }

  const mention = mentionDomain(mail.text, domains);

  return mention === null ? null : { via: "mention", domain: mention };
}

/** One stored mail header, as the Gmail message keeps it. */
export interface FootprintMailHeader {
  readonly name: string;
  readonly value: string;
}

/**
 * The bulk and automation headers that prove a mail is a broadcast from the sender's side
 * (owner decision 2026-12-01): `List-Id` (RFC 2919), `List-Unsubscribe` (RFC 2369),
 * `Auto-Submitted` other than `no` (RFC 3834), and `Precedence: bulk` or `list`. Lowercase,
 * because header names are case-insensitive.
 */
export const FOOTPRINT_BULK_HEADER_NAMES = [
  "list-id",
  "list-unsubscribe",
  "auto-submitted",
  "precedence",
] as const;

/** Which bulk or automation header proved the broadcast. */
export type FootprintBroadcastProof = (typeof FOOTPRINT_BULK_HEADER_NAMES)[number];

/** The `Precedence` values that mark mass mail. `junk` is not a broadcast mark here. */
const BULK_PRECEDENCE_VALUES: ReadonlySet<string> = new Set(["bulk", "list"]);

/**
 * The first bulk or automation header the mail carries, or null. A header with an empty value
 * proves nothing. `Auto-Submitted` reads its keyword before any parameter (`auto-generated;
 * owner-email=…`), and `no` is the RFC 3834 value for mail a person sent.
 */
export function footprintBroadcastProof(
  headers: readonly FootprintMailHeader[],
): FootprintBroadcastProof | null {
  for (const header of headers) {
    const name = header.name.trim().toLowerCase();
    const value = header.value.trim();

    if (value === "") continue;

    switch (name) {
      case "list-id":
      case "list-unsubscribe":
        return name;
      case "auto-submitted": {
        const keyword = value.split(";")[0]?.trim().toLowerCase() ?? "";

        if (keyword !== "" && keyword !== "no") return name;

        break;
      }

      case "precedence":
        if (BULK_PRECEDENCE_VALUES.has(value.toLowerCase())) return name;

        break;

      default:
        break;
    }
  }

  return null;
}

/** The mail facts the broadcast-identity rule reads: the raw From header and the stored headers. */
export interface FootprintBroadcastMail {
  /** The raw From header, or null when the caller has none. */
  readonly from: string | null;
  /**
   * The mail's stored headers, or the bulk subset of them. `null` when the store kept none: no
   * headers is no proof, so the mail is never a broadcast candidate.
   */
  readonly headers: readonly FootprintMailHeader[] | null;
}

/** What one broadcast candidate asks the fold. */
export interface FootprintBroadcastIdentity {
  /** The registry slug the sender's registrable domain resolves to, when one does. */
  readonly slug: IntegrationSlug | null;
  /**
   * The provider's identity domains: the sender's registrable domain, then the slug's own
   * registrable domains. Never a link host: a link names the subject, not the provider.
   */
  readonly domains: readonly string[];
  /** The sender's parsed domain, so the caller can cite who the mail rode in from. */
  readonly senderDomain: string;
  /** The bulk or automation header that proved the broadcast. */
  readonly proof: FootprintBroadcastProof;
}

/**
 * The broadcast class (decision D2; owner decisions 2026-11-27 and 2026-12-01). A mail is a
 * provider broadcast only with sender-side proof: the sender's registrable domain names the
 * provider, AND the mail carries a bulk or automation header ({@link footprintBroadcastProof}).
 * A mail without such a header is never a candidate and keeps today's weight, so a person's
 * first-contact request (`sam@acme.co` linking `acme.co`) is never demoted.
 *
 * The provider is the sender's registrable domain, resolved against every registry slug, live
 * or planned ({@link footprintSlugForDomain}). Links never pick the provider: an incidental
 * Google link cannot move a Render notice to Gmail. The links of the mail name only the
 * subject, which the notice resolver reads (`resolveNotices`). No sender list or subject match
 * enters (decision D3).
 */
export function footprintBroadcastIdentity(
  mail: FootprintBroadcastMail,
): FootprintBroadcastIdentity | null {
  const senderDomain = parseMailbox(mail.from)?.domain;

  if (senderDomain === undefined) return null;

  const provider = registrableDomain(senderDomain);

  if (provider === null) return null;

  const proof = footprintBroadcastProof(mail.headers ?? []);

  if (proof === null) return null;

  const slug = footprintSlugForDomain(provider);

  return {
    slug,
    domains: footprintDomains([provider, ...(slug === null ? [] : slugIdentityDomains(slug))]),
    senderDomain,
    proof,
  };
}

/** One stored mail's bulk and automation headers, as {@link readFootprintBroadcastHeaders} reads them. */
const broadcastHeaderRowSchema = z.object({
  documentId: z.string(),
  name: z.string(),
  value: z.string(),
});

/**
 * The bulk and automation headers ({@link FOOTPRINT_BULK_HEADER_NAMES}) of each stored Gmail
 * mail, read out of the stored raw message's top-level headers in one statement. A mail whose
 * store kept no such header is absent from the map, which {@link footprintBroadcastIdentity}
 * reads as no proof. A read fault rejects: the caller keeps every mail's weight.
 */
export async function readFootprintBroadcastHeaders(args: {
  userId: string;
  documentIds: readonly string[];
}): Promise<ReadonlyMap<string, readonly FootprintMailHeader[]>> {
  const out = new Map<string, FootprintMailHeader[]>();

  if (args.documentIds.length === 0) return out;

  const rows = rowsFromExecute(
    await db().execute(sql`
      select ${documents.id} as "documentId",
             header.field ->> 'name' as name,
             header.field ->> 'value' as value
        from ${documents}
        cross join lateral jsonb_path_query(${documents.raw}, 'lax $.payload.headers[*]') as header(field)
       where ${documents.userId} = ${args.userId}
         and ${documents.source} = 'gmail'
         and ${inArray(documents.id, [...args.documentIds])}
         and jsonb_typeof(header.field -> 'name') = 'string'
         and jsonb_typeof(header.field -> 'value') = 'string'
         and lower(header.field ->> 'name') in (${sql.join(
           FOOTPRINT_BULK_HEADER_NAMES.map((name) => sql`${name}`),
           sql`, `,
         )})
    `),
    broadcastHeaderRowSchema,
  );

  for (const row of rows) {
    out.set(row.documentId, [
      ...(out.get(row.documentId) ?? []),
      { name: row.name, value: row.value },
    ]);
  }

  return out;
}

/**
 * The registrable domain of a host under the Public Suffix List, private section included, or
 * null for a public suffix itself, an IP, or a string that is not a domain. The private section
 * matters: `foo.onrender.com` is one customer's app, never Render, and `onrender.com` alone is a
 * suffix, so it is no identity.
 */
function registrableDomain(host: string): string | null {
  const parsed = domainSchema.safeParse(host);

  if (!parsed.success) return null;

  const domain = getDomain(parsed.data, { allowPrivateDomains: true });

  if (domain === null) return null;

  const normalized = domainSchema.safeParse(domain);

  return normalized.success ? normalized.data : null;
}

/**
 * The registrable domains a catalog slug declares, from every registry fact that names one: a
 * live entry's `domain`, the object-state definition's `domains` (Railway's `railway.app` and
 * `railway.com`), and the host of each built-in MCP endpoint (`mcp.notion.com`). Each reduces to
 * its registrable domain, so `mail.google.com` is `google.com`.
 */
function slugIdentityDomains(slug: CatalogSlug): readonly string[] {
  const entry = INTEGRATIONS[slug];
  const hosts: string[] = [];

  if (entry.status === "live") hosts.push(entry.domain);

  if (isObjectVocabulary(slug)) hosts.push(...getObjectDef(slug).domains);

  for (const builtIn of builtInMCPProvidersOf(slug)) {
    hosts.push(new URL(builtInEndpointHref(builtIn)).hostname);
  }

  return footprintDomains(hosts);
}

/**
 * The registry slug a registrable domain names, first in registry order, across every catalog
 * slug — live or planned — so a Railway advisory finds a ready Railway MCP connection. The test
 * is equality of registrable domains: a subdomain never stands for its parent, and a parent never
 * stands for one of its subdomains.
 */
function footprintSlugForDomain(provider: string): CatalogSlug | null {
  return CATALOG_SLUGS.find((slug) => slugIdentityDomains(slug).includes(provider)) ?? null;
}

/** The corpus leg of one query: what the reader could actually see, not what exists. */
export type FootprintCorpusLeg =
  | {
      readonly status: "read";
      readonly lookbackDays: number;
      /** Triaged threads in the window whose mail is stored: the rows the search could read. */
      readonly threadsRead: number;
      /** Triaged threads in the window with no stored mail. A positive count holds the negative. */
      readonly unreadMail: number;
      /**
       * Prefilter nominations: stored messages of the window's triaged threads, every message of
       * each thread, not only its latest. The confirm cap bounds the parses, never this count.
       */
      readonly nominated: number;
      /** Nominated mails actually parsed and checked against the domains. */
      readonly mailsChecked: number;
      /** The window's Gmail sight is not proven (`readGmailSightProven`); it backs no negative. */
      readonly historyGapped: boolean;
      readonly hits: readonly FootprintMailHit[];
      /**
       * Sent mail in the window whose stored recipients name a query domain, before the typed
       * parse. The confirm cap bounds the parses, never this count.
       */
      readonly outboundNominated: number;
      /** Nominated sent mails actually parsed and checked against the domains. */
      readonly outboundChecked: number;
      /**
       * Gmail documents in the window whose stored labels cannot say sent or not: metadata with
       * no array `labelIds`. A positive count holds the negative, because the user's own act
       * would be invisible to the outbound leg (decision D5 amendment, slice 2).
       */
      readonly outboundUnidentifiable: number;
      readonly outboundHits: readonly FootprintOutboundHit[];
    }
  | { readonly status: "skipped"; readonly reason: "named-scope" | "no-domains" }
  | { readonly status: "unreadable" };

/** One evidence item. The demotion carries its own absence proof as the `corpus` arm. */
export type FootprintEvidence =
  | { readonly store: "connection"; readonly hit: FootprintConnectionHit }
  | { readonly store: "object"; readonly hit: FootprintObjectHit }
  | { readonly store: "mail"; readonly hit: FootprintMailHit }
  | { readonly store: "outbound"; readonly hit: FootprintOutboundHit }
  | {
      readonly store: "corpus";
      readonly threadsRead: number;
      readonly unreadMail: number;
      readonly nominated: number;
      readonly mailsChecked: number;
      readonly lookbackDays: number;
      /** The outbound leg's coverage: the negative also stands on the user's own sent mail. */
      readonly outboundNominated: number;
      readonly outboundChecked: number;
      readonly outboundUnidentifiable: number;
    };

/** What one projection query asks about (decision D3). */
export interface FootprintQuery {
  /**
   * The registry slug when the broadcast's provider is one Alfred catalogs, else `null`. A
   * live slug gives the fold a credential leg; any cataloged slug gives the typed object
   * leg and the MCP-connection leg, because a planned provider's reducer can still own
   * objects and its MCP connection can still be ready.
   */
  readonly slug: IntegrationSlug | null;
  /**
   * The provider's identity domains: the broadcast mail's own sender and link domains, plus
   * the registry entry's `domain` when the reader knows the slug. Normalized and
   * deduplicated at the reader boundary; entries that are not valid domains are dropped.
   */
  readonly domains: readonly string[];
  /**
   * The object keys the notice names (its named product or object), when it names one. The
   * fold answers at that granularity: provider-wide evidence cannot decide a notice that
   * names one thing, and named keys that resolve to no owned object stay unknown.
   */
  readonly namedKeys?: readonly string[];
}

/** What the stores answered for one query. The pure fold reads only this. */
export interface FootprintSight {
  readonly connections: FootprintLeg<FootprintConnectionHit>;
  readonly objects: FootprintLeg<FootprintObjectHit>;
  readonly corpus: FootprintCorpusLeg;
}

export interface FootprintAnswer {
  readonly verdict: FootprintVerdict;
  /** Non-empty for `in-footprint` and for a confident `not-in-footprint`. */
  readonly evidence: readonly FootprintEvidence[];
}

/**
 * The broadcast mail itself, when the caller holds it. Its named object keys come from the
 * mail-to-object resolver the triage step already runs (`object-links.ts`): the same
 * propose-and-resolve pair, read-only, so the footprint never re-derives the matching.
 */
export interface FootprintNotice {
  readonly subject: string | null;
  /** The mail's full decoded content. */
  readonly content: string;
  /** The raw From header. */
  readonly sender: string | null;
}

/**
 * Each domain reduced to its registrable domain ({@link registrableDomain}), in first-seen
 * order, deduplicated. A public suffix, an IP, or an invalid entry drops out, so the set never
 * admits every sender under `co.uk`, and the broadcast-sender rule never discards a customer's
 * mail as the provider's own.
 */
function footprintDomains(domains: readonly string[]): readonly string[] {
  return [
    ...new Set(
      domains.flatMap((raw) => {
        const domain = registrableDomain(raw);

        return domain === null ? [] : [domain];
      }),
    ),
  ];
}

/** The first query domain that covers `host`, or null. Both sides normalized. */
function matchedDomain(host: string, domains: readonly string[]): string | null {
  for (const domain of domains) {
    if (isDomainOrSubdomain(host, domain)) return domain;
  }

  return null;
}

/** The link hosts of a text, in order, deduplicated, normalized. */
function linkHosts(text: string): readonly string[] {
  const hosts: string[] = [];
  const seen = new Set<string>();

  for (const { host } of collectLinkParts(text)) {
    if (seen.has(host)) continue;

    seen.add(host);
    hosts.push(host);
  }

  return hosts;
}

/** Hostname-like tokens of a text, case-insensitive, at least two labels. */
const HOST_TOKEN_RE = /[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+/gi;

/**
 * The first query domain a decoded text mentions, or null. A mention is identity, not prose
 * (decision D3): the token must be the domain or a subdomain of it, whole labels, so the
 * word "render" and the lookalike `render.commerce.io` match nothing. The comparison itself
 * goes through `isDomainOrSubdomain`, the one domain match.
 */
function mentionDomain(text: string, domains: readonly string[]): string | null {
  for (const token of text.matchAll(HOST_TOKEN_RE)) {
    const parsed = domainSchema.safeParse(token[0]);

    if (!parsed.success) continue;

    const domain = matchedDomain(parsed.data, domains);

    if (domain !== null) return domain;
  }

  return null;
}

/** The matched domain of an identity value's link hosts, or null. */
function identityMatch(identity: string, domains: readonly string[]): string | null {
  for (const host of linkHosts(identity)) {
    const domain = matchedDomain(host, domains);

    if (domain !== null) return domain;
  }

  return null;
}

/**
 * The fold (decision D1). Positive sight in any store is `in-footprint`; otherwise a
 * covered lookback window with at least {@link FOOTPRINT_MIN_CORPUS_THREADS} searchable
 * triaged threads and no hit is `not-in-footprint`; anything thinner, partial, gapped, or
 * faulted is `unknown`. The query's domains arrive normalized from the reader. The fold
 * never sees the stores directly, so an eval or a fixture grades it without a database.
 */
export function foldFootprint(query: FootprintQuery, sight: FootprintSight): FootprintAnswer {
  // No usable identity: no domain ask and no slug. A negative here would answer a question
  // the fold never asked (decision D3), so the verdict stays unknown.
  if (query.slug === null && query.domains.length === 0) {
    return { verdict: "unknown", evidence: [] };
  }

  // A notice that names one thing answers at that granularity. A provider connection or a
  // provider-wide corpus presence cannot decide it; an owned object the named keys resolve
  // to is positive, and anything else stays unknown, never a negative (D5 amendment).
  const namedKeys = query.namedKeys ?? [];

  if (namedKeys.length > 0) {
    const named =
      sight.objects.status === "hit"
        ? sight.objects.hits.filter((hit) => hit.matched.via === "named-key")
        : [];

    if (named.length > 0) {
      return {
        verdict: "in-footprint",
        evidence: named.map((hit) => ({ store: "object" as const, hit })),
      };
    }

    return { verdict: "unknown", evidence: [] };
  }

  const evidence: FootprintEvidence[] = [];
  let unreadable = false;

  // A positive stands on its own store's truth, so a faulted sibling leg never hides it.
  if (sight.connections.status === "hit") {
    for (const hit of sight.connections.hits) {
      evidence.push({ store: "connection", hit });
    }
  } else if (sight.connections.status === "unreadable") {
    unreadable = true;
  }

  if (sight.objects.status === "hit") {
    for (const hit of sight.objects.hits) evidence.push({ store: "object", hit });
  } else if (sight.objects.status === "unreadable") {
    unreadable = true;
  }

  if (sight.corpus.status === "read" && sight.corpus.hits.length > 0) {
    for (const hit of sight.corpus.hits) evidence.push({ store: "mail", hit });
  } else if (sight.corpus.status === "unreadable") {
    unreadable = true;
  }

  // The user's own act: sent mail to the provider's domains is durable truth, so it is a
  // positive on its own, ahead of any negative (decision D5 amendment, slice 2).
  if (sight.corpus.status === "read" && sight.corpus.outboundHits.length > 0) {
    for (const hit of sight.corpus.outboundHits) evidence.push({ store: "outbound", hit });
  } else if (sight.corpus.status === "unreadable") {
    unreadable = true;
  }

  if (evidence.length > 0) return { verdict: "in-footprint", evidence };

  // The negative needs every leg readable: a faulted leg is a store the fold could not ask.
  if (unreadable) return { verdict: "unknown", evidence: [] };

  if (sight.corpus.status !== "read") return { verdict: "unknown", evidence: [] };

  const corpus = sight.corpus;

  // Each gap below is a way the corpus sight falls short of looked-and-found-nothing.
  if (query.domains.length === 0) return { verdict: "unknown", evidence: [] };

  if (corpus.historyGapped) return { verdict: "unknown", evidence: [] };

  if (corpus.unreadMail > 0) return { verdict: "unknown", evidence: [] };

  if (corpus.threadsRead < FOOTPRINT_MIN_CORPUS_THREADS)
    return { verdict: "unknown", evidence: [] };

  if (corpus.nominated > FOOTPRINT_CORPUS_CONFIRM_CAP) return { verdict: "unknown", evidence: [] };

  if (corpus.mailsChecked !== corpus.nominated) return { verdict: "unknown", evidence: [] };

  // The outbound leg's own blindness and coverage (decision D5 amendment, slice 2): a window
  // whose stored labels cannot say sent or not, a nomination past the cap, or a nomination the
  // parse never reached, each hides the user's own act from the fold, so the negative waits.
  if (corpus.outboundUnidentifiable > 0) return { verdict: "unknown", evidence: [] };

  if (corpus.outboundNominated > FOOTPRINT_CORPUS_CONFIRM_CAP)
    return { verdict: "unknown", evidence: [] };

  if (corpus.outboundChecked !== corpus.outboundNominated)
    return { verdict: "unknown", evidence: [] };

  return {
    verdict: "not-in-footprint",
    evidence: [
      {
        store: "corpus",
        threadsRead: corpus.threadsRead,
        unreadMail: corpus.unreadMail,
        nominated: corpus.nominated,
        mailsChecked: corpus.mailsChecked,
        lookbackDays: corpus.lookbackDays,
        outboundNominated: corpus.outboundNominated,
        outboundChecked: corpus.outboundChecked,
        outboundUnidentifiable: corpus.outboundUnidentifiable,
      },
    ],
  };
}

/** One ask of a batched read: the caller's key, the query, and the notice when it holds one. */
export interface FootprintAsk {
  /** The caller's own key for the answer, such as the broadcast's document id. */
  readonly key: string;
  readonly query: FootprintQuery;
  /** The broadcast mail itself, when the caller holds it. Its named keys resolve the scope. */
  readonly notice?: FootprintNotice;
}

/**
 * Reads the sight of one query from the live stores and folds it. A thin form of
 * {@link readFootprints} for a caller with one question.
 */
export async function readFootprint(args: {
  userId: string;
  query: FootprintQuery;
  /** The read instant; the corpus window ends here. Defaults to now. */
  at?: Date;
  /** The broadcast mail itself, when the caller holds it. Its named keys resolve the scope. */
  notice?: FootprintNotice;
  abortSignal?: AbortSignal;
}): Promise<FootprintAnswer> {
  const key = "query";

  const answers = await readFootprints({
    userId: args.userId,
    asks: [
      { key, query: args.query, ...(args.notice === undefined ? {} : { notice: args.notice }) },
    ],
    ...(args.at === undefined ? {} : { at: args.at }),
    ...(args.abortSignal === undefined ? {} : { abortSignal: args.abortSignal }),
  });

  return answers.get(key) ?? { verdict: "unknown", evidence: [] };
}

/**
 * Reads the sight of many queries from the live stores and folds each one. Each store is read
 * once for the whole set, never once per query (no query in a loop), and the corpus legs share
 * one snapshot. Every leg degrades on its own: a read fault marks the leg unreadable, which
 * holds the negative verdict back instead of ever producing an unbacked absence proof. An abort
 * rejects the whole read, so a cancelled caller never receives a partial sight.
 */
export async function readFootprints(args: {
  userId: string;
  asks: readonly FootprintAsk[];
  /** The read instant; the corpus window ends here. Defaults to now. */
  at?: Date;
  abortSignal?: AbortSignal;
}): Promise<ReadonlyMap<string, FootprintAnswer>> {
  const { userId, abortSignal } = args;
  const at = args.at ?? new Date();

  abortSignal?.throwIfAborted();

  const notices = await resolveNotices(userId, args.asks, abortSignal);

  // The identity is the caller's domains plus the slug's own registry domains, live or planned,
  // each reduced to its registrable domain (decision D3): the reader never trusts caller input
  // alone, and no public suffix enters.
  const prepared = args.asks.map((ask) => {
    const domains = footprintDomains([
      ...ask.query.domains,
      ...(ask.query.slug !== null && isCatalogSlug(ask.query.slug)
        ? slugIdentityDomains(ask.query.slug)
        : []),
    ]);

    const notice = notices.get(ask.key) ?? NO_NOTICE;
    const namedKeys = [...new Set([...(ask.query.namedKeys ?? []), ...notice.namedKeys])];
    const query: FootprintQuery = { slug: ask.query.slug, domains, namedKeys };

    return { key: ask.key, query, notice };
  });

  const queries = prepared.map((item) => item.query);

  abortSignal?.throwIfAborted();

  const connections = await readConnections(userId, queries);

  abortSignal?.throwIfAborted();

  const objects = await readFootprintObjects(userId, queries);

  abortSignal?.throwIfAborted();

  const corpus = await readCorpus(userId, queries, at, abortSignal);

  // A leg that caught the abort reads as unreadable; the rejection keeps that from reaching
  // the caller as a sight.
  abortSignal?.throwIfAborted();

  const answers = new Map<string, FootprintAnswer>();

  for (const { key, query, notice } of prepared) {
    const objectLeg = objects.get(query) ?? UNREADABLE_LEG;

    const sight: FootprintSight = {
      connections: connections.get(query) ?? UNREADABLE_LEG,
      objects:
        notice.hits.length > 0
          ? {
              status: "hit",
              hits: [...(objectLeg.status === "hit" ? objectLeg.hits : []), ...notice.hits],
            }
          : objectLeg,
      corpus: corpus.get(query) ?? { status: "unreadable" },
    };

    answers.set(key, foldFootprint(query, sight));
  }

  return answers;
}

const UNREADABLE_LEG = { status: "unreadable" } as const;

const NO_NOTICE: ResolvedNotice = { namedKeys: [], hits: [] };

async function readConnections(
  userId: string,
  queries: readonly FootprintQuery[],
): Promise<ReadonlyMap<FootprintQuery, FootprintLeg<FootprintConnectionHit>>> {
  const out = new Map<FootprintQuery, FootprintLeg<FootprintConnectionHit>>();
  const slugs = [...new Set(queries.flatMap((query) => (query.slug === null ? [] : [query.slug])))];

  try {
    // A live provider holds a credential row. A connected credential is durable truth. One
    // read for every live slug of the set.
    const providers = [...new Set(slugs.filter(isLiveProviderSlug).map(credentialProviderOf))];

    const credentials =
      providers.length > 0
        ? await db()
            .select({
              provider: integrationCredentials.provider,
              status: integrationCredentials.status,
              scopes: integrationCredentials.scopes,
              installationId: integrationCredentials.installationId,
              accountLabel: integrationCredentials.accountLabel,
            })
            .from(integrationCredentials)
            .where(
              and(
                eq(integrationCredentials.userId, userId),
                inArray(integrationCredentials.provider, providers),
              ),
            )
        : [];

    // A connection endpoint is evidence too (decision D3): a ready MCP connection to the
    // provider counts, which is the only connection a planned provider such as Railway has.
    const needsMcp = slugs.some(
      (slug) => isCatalogSlug(slug) && builtInMCPProvidersOf(slug).length > 0,
    );

    const owned = needsMcp ? await listOwnedConnections(userId) : [];

    for (const query of queries) {
      const slug = query.slug;

      if (slug === null) {
        out.set(query, { status: "empty" });
        continue;
      }

      const hits: FootprintConnectionHit[] = [];

      if (isLiveProviderSlug(slug)) {
        const entry = INTEGRATIONS[slug];
        const provider = credentialProviderOf(slug);

        for (const row of credentials) {
          if (row.provider === provider && credentialSatisfies(entry.credential, row)) {
            hits.push({ slug, account: row.accountLabel, via: "credential" });
          }
        }
      }

      // The readiness test is the verified-pull reader's own: status ready, endpoint owned by
      // the provider's built-in.
      if (isCatalogSlug(slug)) {
        const builtIns = builtInMCPProvidersOf(slug);

        for (const connection of builtIns.length > 0 ? owned : []) {
          const provider = builtInProviderForEndpoint(connection.server.endpointUrl);

          if (
            provider !== undefined &&
            builtIns.includes(provider) &&
            connection.status === "ready"
          ) {
            hits.push({ slug, account: connection.label, via: "mcp" });
          }
        }
      }

      out.set(query, hits.length > 0 ? { status: "hit", hits } : { status: "empty" });
    }

    return out;
  } catch (err) {
    logger.warn({ err, slugs }, "footprint: the connection leg could not be read");

    return new Map(queries.map((query) => [query, UNREADABLE_LEG]));
  }
}

/**
 * The object-leg admission rule (decision D3): a typed provider match, or an identity value
 * (the row's own URL, or a typed key's value) whose link host sits on the provider's
 * domains. The title and every other prose field never enter, so a personal project named
 * like the provider matches nothing. The return carries what matched, so the evidence cites
 * the identity and not only the row.
 */
export function admitsFootprintObject(args: {
  slug: IntegrationSlug | null;
  domains: readonly string[];
  row: { readonly provider: string; readonly identity: string | null; readonly url: string | null };
}): FootprintObjectMatch | null {
  if (args.slug !== null && args.row.provider === args.slug) {
    return { via: "provider", provider: args.row.provider };
  }

  for (const identity of [args.row.identity, args.row.url]) {
    if (!identity) continue;

    const domain = identityMatch(identity, args.domains);

    if (domain !== null) return { via: "identity", value: identity, domain };
  }

  return null;
}

async function readFootprintObjects(
  userId: string,
  queries: readonly FootprintQuery[],
): Promise<ReadonlyMap<FootprintQuery, FootprintLeg<FootprintObjectHit>>> {
  const out = new Map<FootprintQuery, FootprintLeg<FootprintObjectHit>>();
  const slugs = [...new Set(queries.flatMap((query) => (query.slug === null ? [] : [query.slug])))];
  const domains = [...new Set(queries.flatMap((query) => query.domains))];

  if (slugs.length === 0 && domains.length === 0) {
    for (const query of queries) out.set(query, { status: "empty" });

    return out;
  }

  try {
    // One read per table for the whole set: the union of every query's slugs and domains.
    // The `ILIKE` rows are a prefilter; the admission rule decides per query below.
    // A slug's rows are the rows of its vocabulary: their thing key is on one of its domains. A
    // Vercel row that GitHub relayed is a Vercel row here, whatever its source.
    const slugThingDomains = slugs.flatMap((slug) =>
      isObjectVocabulary(slug) ? getObjectDef(slug).thingDomains : [],
    );

    const directRows = await db()
      .select({
        objectId: integrationObjects.id,
        domain: integrationObjects.domain,
        kind: integrationObjects.kind,
        title: integrationObjects.title,
        url: integrationObjects.url,
        // The row's own URL is its identity.
        identity: integrationObjects.url,
      })
      .from(integrationObjects)
      .where(
        and(
          eq(integrationObjects.userId, userId),
          isNull(integrationObjects.validUntil),
          or(
            slugThingDomains.length > 0
              ? inArray(integrationObjects.domain, slugThingDomains)
              : undefined,
            ...domains.map((domain) => ilike(integrationObjects.url, `%${domain}%`)),
          ),
        ),
      );

    // The hit keeps the name `provider`, which the key rows read from their stored column.
    const direct = directRows.flatMap(({ domain, ...row }) => {
      const vocabulary = objectVocabularyOf({ domain, kind: row.kind });

      return vocabulary ? [{ ...row, provider: vocabulary }] : [];
    });

    // The keys join checks the parent object's bitemporal validity too: a surviving key on
    // an expired object is not footprint (decision D3).
    const keyed = await db()
      .select({
        objectId: integrationObjectKeys.objectId,
        provider: integrationObjectKeys.provider,
        kind: integrationObjects.kind,
        title: integrationObjects.title,
        url: integrationObjects.url,
        identity: integrationObjectKeys.keyValue,
      })
      .from(integrationObjectKeys)
      .innerJoin(integrationObjects, eq(integrationObjects.id, integrationObjectKeys.objectId))
      .where(
        and(
          eq(integrationObjectKeys.userId, userId),
          isNull(integrationObjects.validUntil),
          or(
            slugs.length > 0 ? inArray(integrationObjectKeys.provider, slugs) : undefined,
            ...domains.map((domain) => ilike(integrationObjectKeys.keyValue, `%${domain}%`)),
          ),
        ),
      );

    for (const query of queries) {
      if (query.slug === null && query.domains.length === 0) {
        out.set(query, { status: "empty" });
        continue;
      }

      // One admission and citation path for both reads. The first citation stands.
      const byObject = new Map<string, FootprintObjectHit>();

      for (const row of [...direct, ...keyed]) {
        if (byObject.has(row.objectId)) continue;

        const matched = admitsFootprintObject({
          slug: query.slug,
          domains: query.domains,
          row: { provider: row.provider, identity: row.identity, url: row.url },
        });

        if (matched === null) continue;

        byObject.set(row.objectId, {
          objectId: row.objectId,
          provider: row.provider,
          kind: row.kind,
          title: row.title,
          url: row.url,
          matched,
        });
      }

      out.set(
        query,
        byObject.size > 0 ? { status: "hit", hits: [...byObject.values()] } : { status: "empty" },
      );
    }

    return out;
  } catch (err) {
    logger.warn({ err }, "footprint: the object leg could not be read");

    return new Map(queries.map((query) => [query, UNREADABLE_LEG]));
  }
}

/** A notice's named keys and the owned objects they resolve to. */
interface ResolvedNotice {
  /**
   * What the notice names: the adapters' explicit keys, then the id values of each provider link
   * the identity probe holds. Non-empty means the notice names one thing, so the fold answers at
   * that granularity and never falls through to the provider-wide answer.
   */
  readonly namedKeys: readonly string[];
  readonly hits: readonly FootprintObjectHit[];
}

/**
 * Each notice's named keys and the owned objects they resolve to. The matching is the triage
 * step's own mail-to-object resolver (`object-links.ts`): the same propose-and-resolve pair
 * the `about` observation runs, read-only, so the footprint never re-derives it. One resolve
 * call covers every notice of the set.
 *
 * Named scope (owner decision 2026-12-01): a notice names a thing when the adapters propose a
 * key OR the identity probe holds a provider link. A Railway deployment link proposes no key
 * (`railway-adapter.ts` proposes nothing from text); it names its deployment only through the
 * probe. Either way the notice is scoped, so an inconclusive resolution — nothing resolved, or a
 * resolve that faulted — is `unknown` in the fold, never the provider-wide answer and never a
 * negative.
 */
async function resolveNotices(
  userId: string,
  asks: readonly FootprintAsk[],
  abortSignal?: AbortSignal,
): Promise<ReadonlyMap<string, ResolvedNotice>> {
  const proposals = asks.flatMap((ask) => {
    if (ask.notice === undefined) return [];

    const candidates = proposeReconcileCandidates(
      {
        id: `footprint:notice:${ask.key}`,
        text: { subject: ask.notice.subject ?? "", content: ask.notice.content },
      },
      { reading: "about", sender: ask.notice.sender },
    );

    return candidates === null ? [] : [{ key: ask.key, candidates }];
  });

  const out = new Map<string, ResolvedNotice>();

  if (proposals.length === 0) return out;

  let resolved: Awaited<ReturnType<typeof reconcileEvidence>> | null = null;

  try {
    resolved = await reconcileEvidence({
      userId,
      subjects: proposals.map((proposal) => proposal.candidates),
      ...(abortSignal === undefined ? {} : { abortSignal }),
    });
  } catch (err) {
    // A fault leaves every scoped notice unresolved, which the fold reads as unknown.
    logger.warn({ err }, "footprint: the notice keys could not be resolved");
  }

  for (const { key, candidates } of proposals) {
    const states = resolved?.get(candidates.id) ?? [];

    const probeValues = (candidates.probe?.references ?? []).flatMap((reference) => [
      ...reference.labeled.map(({ value }) => value),
      ...reference.strong,
    ]);

    out.set(key, {
      namedKeys: [
        ...new Set([...candidates.keys.map((candidate) => candidate.keyValue), ...probeValues]),
      ],
      hits: states.map(({ key: matchedKey, state }) => ({
        objectId: state.objectId,
        provider: state.vocabulary,
        kind: state.kind,
        title: state.title,
        url: state.url,
        matched: { via: "named-key" as const, value: matchedKey.keyValue },
      })),
    });
  }

  return out;
}

/** One nominated triage row: the stored mail the confirm step parses in full. */
interface NominatedMail {
  readonly title: string | null;
  readonly content: string;
  readonly raw: unknown;
  readonly metadata: unknown;
}

/**
 * The decoded identities of one stored mail, for {@link footprintMailTouch}. The parse is
 * the mail-facts reader's own, minus its body cap: a link past the cap still confirms.
 */
function storedMailTouch(
  mail: NominatedMail,
  domains: readonly string[],
): FootprintMailTouch | null {
  const message = parseStoredGmailMessage(mail.raw);
  const metadata = parseGmailDocumentMetadata(mail.metadata);
  const headers = gmailHeaderLookup(message?.payload?.headers);

  const senderDomain = parseMailbox(metadata.from ?? headers.get("from"))?.domain ?? null;

  const body = message
    ? extractMessageContent(message).body
    : extractGmailDocumentBody(mail.content, {
        from: metadata.from,
        to: metadata.to,
        cc: metadata.cc,
        subject: mail.title,
      });

  // `extractMessageContent` keeps only each anchor's origin. The full HTML part keeps the whole
  // href, and `collectLinkParts` reads a link out of an href, so the full target survives.
  const html = message ? extractMessageHtml(message) : null;

  const hostText = [body, html].filter((part): part is string => part !== null && part !== "");

  return footprintMailTouch(
    {
      senderDomain,
      linkHosts: linkHosts(hostText.join("\n")),
      text: `${mail.title ?? ""}\n${body}`,
    },
    domains,
  );
}

/** One row of a batched nomination: the ask it answers, the ask's full count, and one mail. */
const nominationRowSchema = z.object({
  ask: z.number().int().nonnegative(),
  nominated: z.number().int().nonnegative(),
  documentId: z.string(),
  threadId: z.string().nullable(),
});

type NominatedRow = z.output<typeof nominationRowSchema>;

/** The per-ask nomination totals and the capped mails each ask confirms. */
interface Nominations {
  readonly count: ReadonlyMap<number, number>;
  readonly mails: ReadonlyMap<number, readonly NominatedRow[]>;
}

function nominationsOf(rows: readonly NominatedRow[]): Nominations {
  const count = new Map<number, number>();
  const mails = new Map<number, NominatedRow[]>();

  for (const row of rows) {
    count.set(row.ask, row.nominated);
    mails.set(row.ask, [...(mails.get(row.ask) ?? []), row]);
  }

  return { count, mails };
}

/** The distinct document ids of every ask's capped nominations. */
function nominatedDocumentIds(nominations: Nominations): string[] {
  return [
    ...new Set(
      [...nominations.mails.values()].flatMap((rows) => rows.map((row) => row.documentId)),
    ),
  ];
}

/**
 * The `(ask, pattern)` rows that drive a batched nomination: one row per query domain, so a
 * single statement answers every ask of the set. The patterns are a substring prefilter; the
 * typed parse decides.
 */
function askPatterns(asked: readonly FootprintQuery[]): SQL {
  return sql.join(
    asked.flatMap((query, index) =>
      query.domains.map((domain) => sql`(${index}::int, ${`%${domain}%`}::text)`),
    ),
    sql`, `,
  );
}

/**
 * Whether the Gmail sight of the lookback window is proven, read inside the corpus snapshot.
 * This is the single coverage call site of the projection: `not-in-footprint` requires proven
 * sight over the whole window (owner decision 2026-12-01), and nothing else in the reader decides
 * coverage. Every Gmail credential of the user must hold proven sight since `windowStart`; a user
 * with no Gmail credential has no sight. A read that faults fails the snapshot, so the leg is
 * unreadable and the verdict stays unknown.
 */
async function readGmailSightProven(
  tx: DbTransaction,
  userId: string,
  windowStart: Date,
  at: Date,
): Promise<boolean> {
  const sight = await readGmailMailSight({ userId, since: windowStart, now: at, runner: tx });

  if (sight.size === 0) return false;

  return [...sight.values()].every((credential) => credential.sighted);
}

async function readCorpus(
  userId: string,
  queries: readonly FootprintQuery[],
  at: Date,
  abortSignal?: AbortSignal,
): Promise<ReadonlyMap<FootprintQuery, FootprintCorpusLeg>> {
  const lookbackDays = FOOTPRINT_LOOKBACK_DAYS;
  const windowStart = new Date(at.getTime() - lookbackDays * 24 * 60 * 60 * 1000);
  const out = new Map<FootprintQuery, FootprintCorpusLeg>();
  const asked: FootprintQuery[] = [];

  for (const query of queries) {
    // A named-scope query never searches the corpus: the fold answers at the named
    // granularity, so the provider-wide corpus sight decides nothing.
    if ((query.namedKeys ?? []).length > 0) {
      out.set(query, { status: "skipped", reason: "named-scope" });
    } else if (query.domains.length === 0) {
      out.set(query, { status: "skipped", reason: "no-domains" });
    } else {
      asked.push(query);
    }
  }

  if (asked.length === 0) return out;

  // The window closes at the read instant on both ends: a message classified after `at` is
  // outside the sight the verdict answers for.
  const windowWhere = and(
    eq(emailTriage.userId, userId),
    gte(emailTriage.classifiedAt, windowStart),
    lte(emailTriage.classifiedAt, at),
  );

  // The outbound window's time base is the mail's own written time, with the store's arrival
  // time as the fallback: the user's act is when they wrote it, and a Gmail history backfill
  // carries old sent mail in late. The corpus leg's triage rows keep `classifiedAt`.
  const writtenAtSql = sql`coalesce(${documents.authoredAt}, ${documents.ingestedAt})`;

  const windowDocumentSql = sql`${documents.userId} = ${userId}
    and ${documents.source} = 'gmail'
    and ${writtenAtSql} >= ${windowStart}
    and ${writtenAtSql} <= ${at}`;

  try {
    // One snapshot for every corpus read (`REPEATABLE READ`, read-only): the gap check, the
    // counts, and the nomination scans see the same rows, so no write between two statements
    // can make both a count and a search report zero for the same mail.
    const sight = await db().transaction(
      async (tx) => {
        // The one coverage call site: a window whose Gmail sight is not proven backs no
        // negative (see `readGmailSightProven`).
        const historyGapped = !(await readGmailSightProven(tx, userId, windowStart, at));

        abortSignal?.throwIfAborted();

        // Triaged threads in the window, and those whose mail is stored, in one statement.
        const [window] = await tx
          .select({
            triage: sql<number>`count(*)::int`,
            mail: sql<number>`count(${documents.id})::int`,
          })
          .from(emailTriage)
          .leftJoin(documents, eq(documents.id, emailTriage.documentId))
          .where(windowWhere);

        // Gmail documents in the window whose stored labels cannot say sent or not
        // (`gmailSentUnknowableSql`). The user's act would be invisible to the outbound leg
        // (decision D5 amendment, slice 2).
        const [unidentifiable] = await tx
          .select({ rows: sql<number>`count(*)::int` })
          .from(documents)
          .where(sql`${windowDocumentSql} and ${gmailSentUnknowableSql()}`);

        abortSignal?.throwIfAborted();

        // The stored messages of the window's triaged threads that mention a query domain, per
        // ask, with each ask's full count and its newest confirm-cap rows. The search reads every
        // stored message of each thread — the triage pointer and every message written in the
        // window — never only the latest classified one, so an earlier handoff link still counts
        // after a plain "thanks" moved the pointer. The pointer row stays in, so the search
        // covers every row the thread count read. A substring scan only nominates; the
        // stored-message parse and the typed domain match decide, so a word lookalike
        // (`render.commerce.io`) matches nothing.
        const corpusNominations = nominationsOf(
          rowsFromExecute(
            await tx.execute(sql`
              with asks(ask, pattern) as (values ${askPatterns(asked)}),
              nominated as (
                select distinct asks.ask,
                       ${emailTriage.sourceThreadId} as thread_id,
                       ${documents.id} as document_id,
                       ${writtenAtSql} as written_at
                  from asks
                  cross join ${emailTriage}
                  join ${documents}
                    on ${documents.userId} = ${emailTriage.userId}
                   and ${documents.source} = 'gmail'
                   and ${documents.sourceThreadId} = ${emailTriage.sourceThreadId}
                 where ${windowWhere}
                   and (${documents.id} = ${emailTriage.documentId} or (${windowDocumentSql}))
                   and ${documents.content} ilike asks.pattern
              ),
              ranked as (
                select ask, document_id, thread_id,
                       count(*) over (partition by ask)::int as nominated,
                       row_number() over (partition by ask order by written_at desc, document_id) as rank
                  from nominated
              )
              select ask, nominated, document_id as "documentId", thread_id as "threadId"
                from ranked
               where rank <= ${FOOTPRINT_CORPUS_CONFIRM_CAP}
            `),
            nominationRowSchema,
          ),
        );

        abortSignal?.throwIfAborted();

        // The user's own sent mail in the window addressed to a query domain, per ask (decision
        // D5 amendment, slice 2). The sent prefilter is the shared rule over every signal the
        // reducer's sent rule reads (`gmailSentMessageSql`); the recipient prefilter reads the raw To, Cc, and Bcc headers and the
        // stored To and Cc, as the reducer does; the reducer's parse decides.
        const outboundNominations = nominationsOf(
          rowsFromExecute(
            await tx.execute(sql`
              with asks(ask, pattern) as (values ${askPatterns(asked)}),
              nominated as (
                select distinct asks.ask,
                       ${documents.id} as document_id,
                       ${documents.sourceThreadId} as thread_id,
                       ${writtenAtSql} as written_at
                  from asks
                  cross join ${documents}
                 where ${windowDocumentSql}
                   and ${gmailSentMessageSql()}
                   and (
                     ${documents.metadata} ->> 'to' ilike asks.pattern
                     or ${documents.metadata} ->> 'cc' ilike asks.pattern
                     or exists (
                       select 1
                         from jsonb_path_query(${documents.raw}, 'lax $.payload.headers[*]') as header(field)
                        where lower(header.field ->> 'name') in ('to', 'cc', 'bcc')
                          and header.field ->> 'value' ilike asks.pattern
                     )
                   )
              ),
              ranked as (
                select ask, document_id, thread_id,
                       count(*) over (partition by ask)::int as nominated,
                       row_number() over (partition by ask order by written_at desc, document_id) as rank
                  from nominated
              )
              select ask, nominated, document_id as "documentId", thread_id as "threadId"
                from ranked
               where rank <= ${FOOTPRINT_CORPUS_CONFIRM_CAP}
            `),
            nominationRowSchema,
          ),
        );

        abortSignal?.throwIfAborted();

        // The nominated mails themselves, each read once for the whole set.
        const corpusIds = nominatedDocumentIds(corpusNominations);

        const corpusMail =
          corpusIds.length > 0
            ? await tx
                .select({
                  documentId: documents.id,
                  title: documents.title,
                  content: documents.content,
                  raw: documents.raw,
                  metadata: documents.metadata,
                })
                .from(documents)
                .where(inArray(documents.id, corpusIds))
            : [];

        const outboundIds = nominatedDocumentIds(outboundNominations);

        const outboundMail =
          outboundIds.length > 0
            ? await tx
                .select({
                  id: documents.id,
                  userId: documents.userId,
                  sourceId: documents.sourceId,
                  sourceThreadId: documents.sourceThreadId,
                  accountId: documents.accountId,
                  title: documents.title,
                  authoredAt: documents.authoredAt,
                  raw: documents.raw,
                  metadata: documents.metadata,
                })
                .from(documents)
                .where(inArray(documents.id, outboundIds))
            : [];

        return {
          historyGapped,
          triageRows: window?.triage ?? 0,
          mailRows: window?.mail ?? 0,
          unidentifiable: unidentifiable?.rows ?? 0,
          corpusNominations,
          outboundNominations,
          corpusMail: new Map(corpusMail.map((row) => [row.documentId, row])),
          outboundMail: new Map(outboundMail.map((row) => [row.id, row])),
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );

    for (const [index, query] of asked.entries()) {
      const hits: FootprintMailHit[] = [];
      let mailsChecked = 0;

      for (const { documentId, threadId } of sight.corpusNominations.mails.get(index) ?? []) {
        const mail = sight.corpusMail.get(documentId);

        if (mail === undefined) continue;

        mailsChecked++;

        const touch = storedMailTouch(mail, query.domains);

        if (touch === null) continue;

        hits.push({
          documentId,
          threadId,
          matchedDomain: touch.domain,
          via: touch.via,
        });
      }

      const outboundHits: FootprintOutboundHit[] = [];
      let outboundChecked = 0;

      for (const { documentId } of sight.outboundNominations.mails.get(index) ?? []) {
        const mail = sight.outboundMail.get(documentId);

        if (mail === undefined) continue;

        const read = sentMailRecipientDomain(mail, query.domains);

        // Only a mail whose recipients parsed in full is checked; one the reducer could not
        // read, or whose recipient list dropped an address, keeps the negative back.
        if (read.status === "unparsed") continue;

        outboundChecked++;

        if (read.status === "matched") {
          outboundHits.push({ documentId, matchedDomain: read.domain });
        }
      }

      out.set(query, {
        status: "read",
        lookbackDays,
        threadsRead: sight.mailRows,
        unreadMail: sight.triageRows - sight.mailRows,
        nominated: sight.corpusNominations.count.get(index) ?? 0,
        mailsChecked,
        historyGapped: sight.historyGapped,
        hits,
        outboundNominated: sight.outboundNominations.count.get(index) ?? 0,
        outboundChecked,
        outboundUnidentifiable: sight.unidentifiable,
        outboundHits,
      });
    }

    return out;
  } catch (err) {
    logger.warn({ err }, "footprint: the corpus leg could not be read");

    for (const query of asked) out.set(query, { status: "unreadable" });

    return out;
  }
}

/**
 * Who one stored sent mail went to, matched against the query domains. The reader is the Gmail
 * reducer's own (`reduceGmailDocument`): the raw To, Cc, and Bcc headers first and the stored
 * metadata as the fallback, so the footprint and the user model agree on who the user wrote to.
 * A mail the reducer skips, or whose recipient list dropped an unparseable address, is
 * `unparsed`: a dropped address could be the provider, so it never counts as checked.
 */
function sentMailRecipientDomain(
  row: GmailDocumentForReduction,
  domains: readonly string[],
):
  | { readonly status: "unparsed" }
  | { readonly status: "matched"; readonly domain: string }
  | { readonly status: "none" } {
  const reduced = reduceGmailDocument(row);
  const observation = reduced.observations[0];

  if (
    observation === undefined ||
    reduced.issues.some((issue) => issue.code === "dropped_unparseable_recipient")
  ) {
    return { status: "unparsed" };
  }

  // The reducer's own sent rule decides: `isSent`, or a `SENT` label in the raw message or the
  // stored metadata. A nominated mail it reads as received is checked, and is no evidence.
  const payload = gmailEmailMessagePayloadSchema.safeParse(observation.payload);

  if (!payload.success) return { status: "unparsed" };

  if (!payload.data.isSent) return { status: "none" };

  for (const participant of observation.participants?.items ?? []) {
    if (participant.role !== "to" && participant.role !== "cc" && participant.role !== "bcc") {
      continue;
    }

    if (participant.identity.kind !== "email") continue;

    const domain = parseMailbox(participant.identity.value)?.domain;

    if (domain === undefined) continue;

    const matched = matchedDomain(domain, domains);

    if (matched !== null) return { status: "matched", domain: matched };
  }

  return { status: "none" };
}
