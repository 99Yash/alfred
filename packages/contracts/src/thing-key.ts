import { getDomain } from "tldts";
import { isValidDomain, normalizeDomain } from "./domain";

/**
 * The key of a thing (ADR-0122 decision 3c, amendment 2026-12-11). A thing is a key from the
 * evidence: its domain and its canonical URL, or its domain, its scope, and its id as the receipt
 * writes it. The domain is part of the key only. It is not a proof of authority (ADR-0141
 * decision 9). The key does not depend on a connection, so a later connect or disconnect does not
 * build it again. No kind is part of the key.
 *
 * {@link thingKey} is the only key builder. A link between two things joins two keys that it built
 * (resolution.md option C).
 */

declare const registrableDomainBrand: unique symbol;

/**
 * A registrable domain under the ICANN section of the Public Suffix List: `github.com`,
 * `linear.app`, `atlassian.net`. The private section does not count, so the domain of a Vercel
 * preview `x.vercel.app` is `vercel.app` (ADR-0122 decision 3c, amendment 2026-12-11).
 */
export type RegistrableDomain = string & { readonly [registrableDomainBrand]: true };

/** The registrable domain of a host, or `null` for an IP address, a bare suffix, or a bad host. */
export function registrableDomain(host: string): RegistrableDomain | null {
  const normalized = normalizeDomain(host);

  if (!isValidDomain(normalized)) return null;

  const domain = getDomain(normalized, { allowPrivateDomains: false });

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the brand's mint, after the Public Suffix List read
  return domain && isValidDomain(domain) ? (domain as RegistrableDomain) : null;
}

/** A thing as the evidence or a source names it (ADR-0122 decision 3c). */
export interface ThingRef {
  /** Who owns the thing: `github.com`, `linear.app`, `atlassian.net`. */
  readonly domain: RegistrableDomain;
  /** The canonical URL, or the id exactly as written (`PROJ-91`). */
  readonly key: string;
  /** For display only: "PR #12 in acme/api". Nothing reads it as a rule. */
  readonly label?: string;
}

/**
 * A thing with no URL: its id as the receipt writes it, and the scope in the same receipt (the
 * repository of a check suite or a CI target, the project of a deployment). The domain is the
 * domain of the source that gave the id: the `domain` of a built-in entry, or the endpoint domain of
 * a server.
 */
export interface ScopedThingId {
  readonly domain: RegistrableDomain;
  readonly scope: string;
  readonly id: string;
}

/** What {@link thingKey} reads: a URL, a scoped id, or a ref. */
export type ThingKeyInput = { readonly url: string } | ScopedThingId | ThingRef;

declare const thingKeyBrand: unique symbol;

/** The normalized key of a thing. Build it with {@link thingKey}. No writer spells a key by hand. */
export type ThingKey = {
  readonly domain: RegistrableDomain;
  readonly key: string;
} & { readonly [thingKeyBrand]: true };

/** A longer key is not an identity. A URL with a long query is still well under it. */
const MAX_THING_KEY_LENGTH = 2048;

/** Joins a scope and an id. A repository and a project id hold no `#`, so the first one splits. */
const SCOPE_SEPARATOR = "#";

/**
 * The canonical form of a URL key: no fragment, no `utm_*` parameter, and no trailing slash. The
 * other parameters stay, because some name the thing (`?environmentId=`). `null` for a URL that is
 * not `http` or `https`, or that holds a user name or a password.
 */
function normalizeThingUrl(raw: string): { url: string; domain: RegistrableDomain } | null {
  let url: URL;

  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }

  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
    return null;
  }

  const domain = registrableDomain(url.hostname);

  if (!domain) return null;

  const kept = new URLSearchParams();

  for (const [name, value] of url.searchParams) {
    if (!name.toLowerCase().startsWith("utm_")) kept.append(name, value);
  }

  url.search = kept.toString();

  const path = url.pathname.replace(/\/+$/, "");

  return { url: `${url.protocol}//${url.host}${path}${url.search}`, domain };
}

function mint(domain: RegistrableDomain, key: string): ThingKey | null {
  if (key.length === 0 || key.length > MAX_THING_KEY_LENGTH) return null;

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the brand's mint, after the normalization
  return { domain, key } as ThingKey;
}

/** A URL key, with the domain of its host. A key that is not an `http` URL gives `null`. */
function urlThingKey(raw: string): ThingKey | null {
  const normalized = normalizeThingUrl(raw);

  return normalized && mint(normalized.domain, normalized.url);
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}

/**
 * The one key builder (ADR-0122 decision 3c). A URL comes first: a ref whose key is a URL gets the
 * domain of that URL. A scoped id joins its scope and its id. `null` drops the target: a URL that
 * does not parse, an empty scope or id, or a scope that holds the separator.
 */
export function thingKey(input: ThingKeyInput): ThingKey | null {
  if ("url" in input) return urlThingKey(input.url);

  if ("scope" in input) {
    const scope = input.scope.trim();
    const id = input.id.trim();

    if (!scope || !id || scope.includes(SCOPE_SEPARATOR)) return null;

    return mint(input.domain, `${scope}${SCOPE_SEPARATOR}${id}`);
  }

  if (isHttpUrl(input.key)) return urlThingKey(input.key);

  return mint(input.domain, input.key.trim());
}

/**
 * The parser of the stored `domain` and `key` columns. `null` when the row has no key. A stored key
 * that {@link thingKey} would not build as it is gives `null` too, so a reader never trusts a key
 * that no writer could mint.
 */
export function parseStoredThingKey(columns: {
  domain: string | null;
  key: string | null;
}): ThingKey | null {
  if (columns.domain === null || columns.key === null) return null;

  const domain = registrableDomain(columns.domain);

  if (domain !== columns.domain) return null;

  const parsed = thingKey({ domain, key: columns.key });

  return parsed?.domain === columns.domain && parsed.key === columns.key ? parsed : null;
}

/** True when two keys name one thing. */
export function sameThing(a: ThingKey, b: ThingKey): boolean {
  return a.domain === b.domain && a.key === b.key;
}

/** The two stored columns of a thing key, for a writer. `null` writes a row with no key. */
export function thingKeyColumns(thing: ThingKey | null): {
  domain: string | null;
  key: string | null;
} {
  return thing ? { domain: thing.domain, key: thing.key } : { domain: null, key: null };
}
