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

/**
 * The registrable domain of a host that a source declares, such as the `domain` of a registry
 * entry. A host that does not resolve is a bad declaration, so this throws. A caller at module
 * scope then fails at import, and no fold drops its keys later with no log.
 */
export function declaredRegistrableDomain(host: string): RegistrableDomain {
  const domain = registrableDomain(host);

  if (!domain) throw new Error(`Not a registrable domain: ${host}`);

  return domain;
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
 * The scope of a thing with no URL, from the same receipt (ADR-0122 decision 3c, amendment
 * 2026-12-11). Each arm names what the scope is, so {@link thingKey} owns its canonical form.
 */
export type ThingScope =
  /** A Git repository `owner/repo`: the scope of a check suite or a CI target. */
  | { readonly repository: string }
  /** A project id as the source writes it: the scope of a deployment. */
  | { readonly project: string };

/**
 * A thing with no URL: its id as the receipt writes it, and the scope in the same receipt. The
 * domain is the domain of the source that gave the id: the `domain` of a built-in entry, or the
 * endpoint domain of a server. The id is its parts in order: one part (`[suiteId]`), or more
 * (`[branch, environment]`).
 */
export interface ScopedThingId {
  readonly domain: RegistrableDomain;
  readonly scope: ThingScope;
  readonly id: readonly [string, ...string[]];
}

/** What {@link thingKey} reads: a URL, a scoped id, or a ref. */
export type ThingKeyInput = { readonly url: string } | ScopedThingId | ThingRef;

declare const thingKeyBrand: unique symbol;

/** The normalized key of a thing. Build it with {@link thingKey}. No writer spells a key by hand. */
export type ThingKey = {
  readonly domain: RegistrableDomain;
  readonly key: string;
} & { readonly [thingKeyBrand]: true };

/**
 * The most UTF-8 bytes in a key. A Postgres btree row holds at most 2704 bytes, and the row of
 * `integration_objects_thing_idx` holds the user id, the domain (253 bytes at most), and the key.
 */
const MAX_THING_KEY_BYTES = 2048;

const UTF8_ENCODER = new TextEncoder();

/**
 * The one join of a scoped key, for every domain: the scope, then each part of the id, with this
 * separator between them (`owner/repo#main`, `prj_1#main#preview`). The scope and each part except
 * the last hold no separator, so a split from the left with the count of parts is exact. The last
 * part can hold it, because a Git branch can.
 */
const SCOPE_SEPARATOR = "#";

/** One segment of a Git repository name, as GitHub accepts it. */
const REPOSITORY_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

/**
 * The canonical form of a scope. A repository is `owner/repo` in lower case, because GitHub names
 * are not case-sensitive. A project id is opaque, so it keeps its case. `null` for a bad scope.
 */
function canonicalScope(scope: ThingScope): string | null {
  if ("repository" in scope) {
    const { repository } = scope;
    const segments = repository.trim().split("/");

    if (segments.length !== 2 || !segments.every((part) => REPOSITORY_SEGMENT_RE.test(part))) {
      return null;
    }

    return segments.join("/").toLowerCase();
  }

  const project = scope.project.trim();

  return project && !project.includes(SCOPE_SEPARATOR) ? project : null;
}

/** The parts of an id, trimmed. `null` for an empty part, or a separator before the last part. */
function canonicalIdParts(id: ScopedThingId["id"]): string[] | null {
  const parts = id.map((part) => part.trim());

  if (parts.some((part) => !part)) return null;

  return parts.slice(0, -1).some((part) => part.includes(SCOPE_SEPARATOR)) ? null : parts;
}

const GITHUB_ISSUE_SECTIONS: ReadonlySet<string> = new Set(["pull", "issues"]);

/**
 * GitHub's canonical URL. `www.` goes, and the owner and the repository fold to lower case,
 * because GitHub names are not case-sensitive. An issue and a pull request share one number in a
 * repository, and GitHub sends `/issues/N` and `/pull/N` to the same page. Thus both give `/pull/N`
 * with no sub-path and no query (`/pull/12/files`, `?notification_referrer_id=`). `/pull/` is the
 * form that a pull request webhook writes.
 */
function canonicalGithubUrl(url: URL): void {
  if (url.hostname === "www.github.com") url.hostname = "github.com";

  if (url.hostname !== "github.com") return;

  const [, owner = "", repository = "", ...rest] = url.pathname.split("/");

  if (!owner) return;

  const repositoryPath = `/${owner.toLowerCase()}/${repository.toLowerCase()}`;
  const [section = "", number = ""] = rest;
  const issueNumber = /^\d+$/.test(number) ? Number(number) : 0;

  if (
    repository &&
    GITHUB_ISSUE_SECTIONS.has(section) &&
    Number.isSafeInteger(issueNumber) &&
    issueNumber >= 1
  ) {
    url.pathname = `${repositoryPath}/pull/${issueNumber}`;
    url.search = "";

    return;
  }

  // The generic form drops the slash that an empty repository leaves.
  url.pathname = [repositoryPath, ...rest].join("/");
}

/**
 * The canonical URL form of each domain whose things have more than one spelling. This is the one
 * place for a per-domain rule. A domain with no entry gets the generic form only.
 */
const URL_FORMS = new Map([["github.com", canonicalGithubUrl]]);

/**
 * The canonical form of a URL key. Each URL gets `https`, no fragment, no `utm_*` parameter, and no
 * trailing slash. The other parameters stay, because some name the thing (`?environmentId=`). Then
 * the rule of its domain in {@link URL_FORMS} applies. `null` for a URL that is not `http` or
 * `https`, or that holds a user name or a password.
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

  // No thing is two things by its scheme only.
  url.protocol = "https:";
  url.hash = "";

  const kept = new URLSearchParams();

  for (const [name, value] of url.searchParams) {
    if (!name.toLowerCase().startsWith("utm_")) kept.append(name, value);
  }

  url.search = kept.toString();

  URL_FORMS.get(domain)?.(url);

  const path = url.pathname.replace(/\/+$/, "");

  return { url: `${url.protocol}//${url.host}${path}${url.search}`, domain };
}

/** The key, if it is not empty and fits {@link MAX_THING_KEY_BYTES}. It checks the shape only. */
function mint(domain: RegistrableDomain, key: string): ThingKey | null {
  if (key.length === 0 || UTF8_ENCODER.encode(key).byteLength > MAX_THING_KEY_BYTES) return null;

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the brand's mint, after the shape check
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
 * The one key builder (ADR-0122 decision 3c). It owns the canonical form of each key, so a caller
 * passes the values as the receipt writes them.
 * - A URL comes first: a ref whose key is a URL gets the domain of that URL.
 * - A scoped id joins its canonical scope and its parts with {@link SCOPE_SEPARATOR}.
 * - Any other ref keeps its key as written, trimmed (`PROJ-91`, `acme/api#12`).
 *
 * `null` drops the target: a URL that does not parse, a bad scope, an empty part, or a separator
 * in a part before the last.
 */
export function thingKey(input: ThingKeyInput): ThingKey | null {
  if ("url" in input) return urlThingKey(input.url);

  if ("scope" in input) {
    const scope = canonicalScope(input.scope);
    const parts = canonicalIdParts(input.id);

    return scope && parts ? mint(input.domain, [scope, ...parts].join(SCOPE_SEPARATOR)) : null;
  }

  if (isHttpUrl(input.key)) return urlThingKey(input.key);

  return mint(input.domain, input.key.trim());
}

/**
 * The scope and the id of a scoped key, with `idParts` parts in the id: the inverse of the join in
 * {@link thingKey}. The split is from the left, so the last part keeps each separator in it. A
 * scope with the shape of a repository reads as a repository, and any other scope reads as a
 * project. `null` for a URL key, for a key with fewer parts, or for a key that {@link thingKey}
 * does not build again byte for byte.
 */
export function parseScopedThingKey(thing: ThingKey, idParts: number): ScopedThingId | null {
  if (!Number.isSafeInteger(idParts) || idParts < 1) return null;

  const [scopeText = "", ...rest] = thing.key.split(SCOPE_SEPARATOR); // drift-ok: a thing key, not an OAuth scope list

  if (rest.length < idParts) return null;

  const last = rest.slice(idParts - 1).join(SCOPE_SEPARATOR); // drift-ok: a thing key, not an OAuth scope list
  const [first, ...others] = [...rest.slice(0, idParts - 1), last];

  const scope: ThingScope =
    canonicalScope({ repository: scopeText }) === scopeText
      ? { repository: scopeText }
      : { project: scopeText };

  const parsed: ScopedThingId = { domain: thing.domain, scope, id: [first, ...others] };

  return thingKey(parsed)?.key === thing.key ? parsed : null;
}

/**
 * The parser of the stored `domain` and `key` columns. `null` when the row has no key, or when a
 * column does not have the shape of a key: a domain that is not a normalized host name, an empty
 * key, or a key over {@link MAX_THING_KEY_BYTES}.
 *
 * It checks the shape only. The writer owns the canonical form, and a key stays on its row
 * (ADR-0122 decision 3c). Thus a change of the Public Suffix List or of a canonical form does not
 * make a stored row bad, and an older key still reads.
 */
export function parseStoredThingKey(columns: {
  domain: string | null;
  key: string | null;
}): ThingKey | null {
  const { domain, key } = columns;

  if (domain === null || key === null) return null;

  if (normalizeDomain(domain) !== domain || !isValidDomain(domain)) return null;

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the brand's mint, after the shape check of a stored domain
  return mint(domain as RegistrableDomain, key);
}

/** The two stored columns of a thing key, for a writer. `null` writes a row with no key. */
export function thingKeyColumns(thing: ThingKey | null): {
  domain: string | null;
  key: string | null;
} {
  return thing ? { domain: thing.domain, key: thing.key } : { domain: null, key: null };
}
