import dns from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import { causeChain } from "@alfred/contracts";
import { Agent, type Dispatcher } from "undici";

const DEFAULT_MAX_REDIRECTS = 5;

const HOSTED_ENDPOINT_SENSITIVE_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "mcp-session-id",
  "traceparent",
  "tracestate",
  "x-api-key",
]);

export function isHostedEndpointSensitiveHeader(name: string): boolean {
  return HOSTED_ENDPOINT_SENSITIVE_HEADERS.has(name.toLowerCase());
}

function stripHostedEndpointSensitiveHeaders(headers: Headers): void {
  for (const name of HOSTED_ENDPOINT_SENSITIVE_HEADERS) headers.delete(name);
}

/** RFC 3986 `pchar` minus `%`. Only these escapes are safe to decode; others would merge resources. */
const UNESCAPED_PATH_CHARACTER = /^[A-Za-z0-9\-._~!$&'()*+,;=:@]$/;

/**
 * Decode redundant escapes and upper-case the rest. `URL` keeps `/%6Dcp` as is,
 * so without this a user URL could reach a built-in endpoint under another key.
 * `%2F` stays, so `/a%2Fb` and `/a/b` remain two resources.
 */
function canonicalPercentEncoding(path: string): string {
  return path.replace(/%[0-9A-Fa-f]{2}/g, (escape) => {
    const decoded = String.fromCharCode(Number.parseInt(escape.slice(1), 16));

    return UNESCAPED_PATH_CHARACTER.test(decoded) ? decoded : escape.toUpperCase();
  });
}

/**
 * One key per hosted endpoint: origin plus path. Folds what `URL` does not:
 * a trailing slash, a redundant percent escape, and a trailing dot on the host.
 * The built-in lookup and the generic add both key on this, so an unfolded spelling bypasses the built-in refusal.
 * Query and fragment are not identity.
 */
export function hostedEndpointKey(url: URL): string {
  const path = canonicalPercentEncoding(url.pathname).replace(/\/+$/, "");
  const host = url.host.replace(/\.(?=:|$)/, "");

  return `${url.protocol}//${host}${path === "" ? "/" : path}`;
}

export type HostedEndpointErrorCode =
  | "malformed_url"
  | "blocked_scheme"
  | "blocked_host"
  | "blocked_port"
  | "credential_url"
  | "invalid_origin"
  /** A stored placement no longer parses after a name rule tightened. The owner re-adds the key. */
  | "invalid_placement"
  | "origin_mismatch"
  | "redirect_refused"
  | "too_many_redirects"
  /** A response body, or one stream event, passed the caller's byte cap (#1864). */
  | "response_too_large";

export class HostedEndpointError extends Error {
  constructor(
    readonly code: HostedEndpointErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "HostedEndpointError";
  }
}

const BLOCKED_HOST_ERRNO = "EBLOCKEDHOST";

/**
 * Find the refusal under any wrapping, or `null`.
 * A DNS refusal is an `EBLOCKEDHOST` errno under `TypeError: fetch failed`.
 * Uses {@link causeChain} because the MCP SDK keeps the cause on `data`, not `cause`.
 */
export function hostedEndpointErrorFrom(err: unknown): HostedEndpointError | null {
  for (const link of causeChain(err)) {
    if (link instanceof HostedEndpointError) return link;

    if (!(link instanceof Error)) continue;

    // SAFETY: reading Node's errno `code` is a presence check, not a shape assertion.
    if ((link as NodeJS.ErrnoException).code === BLOCKED_HOST_ERRNO) {
      return new HostedEndpointError("blocked_host", link.message);
    }
  }

  return null;
}

type V4Cidr = readonly [base: string, prefixBits: number];

const BLOCKED_V4_CIDRS: readonly V4Cidr[] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.31.196.0", 24],
  ["192.52.193.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["192.175.48.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

function ipv4ToInt(ip: string): number | null {
  const match = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);

  if (!match) return null;
  const parts = match.slice(1).map(Number);

  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  const [a = 0, b = 0, c = 0, d = 0] = parts;

  return a * 2 ** 24 + b * 2 ** 16 + c * 2 ** 8 + d;
}

function ipv4InCidr(value: number, base: string, prefixBits: number): boolean {
  const baseValue = ipv4ToInt(base);

  if (baseValue === null) return false;
  const divisor = 2 ** (32 - prefixBits);

  return Math.floor(value / divisor) === Math.floor(baseValue / divisor);
}

function isBlockedV4(ip: string): boolean {
  const value = ipv4ToInt(ip);

  if (value === null) return true;

  return BLOCKED_V4_CIDRS.some(([base, prefixBits]) => ipv4InCidr(value, base, prefixBits));
}

function expandDottedV4Tail(host: string): string {
  const dotted = host.match(/^(.*:)((?:\d{1,3}\.){3}\d{1,3})$/);

  if (!dotted?.[1] || !dotted[2]) return host;
  const parts = dotted[2].split(".").map(Number);
  const [a, b, c, d] = parts;

  if (
    a === undefined ||
    b === undefined ||
    c === undefined ||
    d === undefined ||
    parts.some((part) => part < 0 || part > 255)
  ) {
    return host;
  }

  const hi = ((a << 8) | b).toString(16);
  const lo = ((c << 8) | d).toString(16);

  return `${dotted[1]}${hi}:${lo}`;
}

function ipv6ToBigInt(ip: string): bigint | null {
  const pieces = expandDottedV4Tail(ip).split("::");

  if (pieces.length > 2) return null;
  const left = pieces[0] ? pieces[0].split(":") : [];
  const right = pieces.length === 2 && pieces[1] ? pieces[1].split(":") : [];

  if (left.length + right.length > 8) return null;
  const fill = pieces.length === 2 ? Array<string>(8 - left.length - right.length).fill("0") : [];
  const hextets = [...left, ...fill, ...right];

  if (hextets.length !== 8) return null;
  let value = 0n;

  for (const part of hextets) {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
    value = (value << 16n) + BigInt(Number.parseInt(part, 16));
  }

  return value;
}

function ipv6InRange(value: bigint, prefix: string, prefixBits: number): boolean {
  const base = ipv6ToBigInt(prefix);

  if (base === null) return false;
  const shift = 128n - BigInt(prefixBits);

  return value >> shift === base >> shift;
}

function isBlockedV6(host: string): boolean {
  const value = ipv6ToBigInt(host);

  if (value === null) return true;

  if (ipv6InRange(value, "::", 96)) return true;

  if (ipv6InRange(value, "::ffff:0:0", 96)) {
    const v4 = Number(value & 0xffffffffn);

    return isBlockedV4(
      `${(v4 >>> 24) & 0xff}.${(v4 >>> 16) & 0xff}.${(v4 >>> 8) & 0xff}.${v4 & 0xff}`,
    );
  }

  return (
    value === 0n ||
    value === 1n ||
    ipv6InRange(value, "fc00::", 7) ||
    ipv6InRange(value, "fe80::", 10) ||
    ipv6InRange(value, "fec0::", 10) ||
    ipv6InRange(value, "ff00::", 8) ||
    ipv6InRange(value, "64:ff9b:1::", 48) ||
    ipv6InRange(value, "100::", 64) ||
    ipv6InRange(value, "2001::", 23) ||
    ipv6InRange(value, "2001:db8::", 32) ||
    ipv6InRange(value, "2002::", 16) ||
    ipv6InRange(value, "3fff::", 20) ||
    ipv6InRange(value, "64:ff9b::", 96)
  );
}

export function isBlockedIp(ip: string): boolean {
  const host = ip
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/%.*$/, "");

  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) return isBlockedV4(host);

  if (host.includes(":")) return isIP(host) !== 6 || isBlockedV6(host);

  return false;
}

export function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");

  if (host === "localhost" || host.endsWith(".localhost")) return true;

  if (host.endsWith(".internal") || host.endsWith(".local")) return true;

  return isBlockedIp(host);
}

const CREDENTIAL_EXACT_NAMES = new Set([
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "auth",
  "authorization",
  "signature",
  "sig",
  "x-amz-signature",
  "x-goog-signature",
  "jwt",
  "secret",
  "client_secret",
  "api_key",
  "apikey",
  "key",
  "code",
]);

const CREDENTIAL_SEGMENT_STEMS = new Set(["token", "secret", "signature", "sig", "auth", "jwt"]);

function segmentParamName(decoded: string): string[] {
  const boundary = "\u0000";

  return decoded
    .replace(/([a-z0-9])([A-Z])/g, `$1${boundary}$2`)
    .replace(/([A-Z]+)([A-Z][a-z])/g, `$1${boundary}$2`)
    .replaceAll(boundary, "-")
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.toLowerCase());
}

export function isCredentialParamName(name: string): boolean {
  if (CREDENTIAL_EXACT_NAMES.has(name.toLowerCase())) return true;

  return segmentParamName(name).some((segment) => CREDENTIAL_SEGMENT_STEMS.has(segment));
}

/** A user name or a password in the URL. A token as the user name (`https://TOKEN@host`) counts. */
export function hasUrlUserinfo(url: URL): boolean {
  return url.username !== "" || url.password !== "";
}

export function hasCredentialQuery(url: URL): boolean {
  for (const [name] of url.searchParams) {
    if (isCredentialParamName(name)) return true;
  }

  return false;
}

function parseUrl(input: string | URL): URL {
  try {
    return new URL(input);
  } catch {
    throw new HostedEndpointError("malformed_url", "The endpoint URL is malformed.");
  }
}

export function validatePublicWebUrl(input: string | URL): URL {
  const url = parseUrl(input);

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new HostedEndpointError("blocked_scheme", "Only HTTP and HTTPS endpoints are allowed.");
  }

  if (hasUrlUserinfo(url)) {
    throw new HostedEndpointError("credential_url", "Endpoint URLs cannot embed credentials.");
  }

  if (isBlockedHost(url.hostname)) {
    throw new HostedEndpointError("blocked_host", "The endpoint host is private or internal.");
  }

  if (url.port !== "") {
    throw new HostedEndpointError("blocked_port", "Only the default web port is allowed.");
  }

  if (hasCredentialQuery(url)) {
    throw new HostedEndpointError("credential_url", "Endpoint URLs cannot carry credentials.");
  }

  return url;
}

/** A corrupt stored origin gets its own code, apart from "the endpoint moved". */
function parseExpectedOrigin(input: string): string {
  let origin: URL;

  try {
    origin = new URL(input);
  } catch {
    throw new HostedEndpointError("invalid_origin", "The stored origin is invalid.");
  }

  if (origin.href !== `${origin.origin}/`) {
    throw new HostedEndpointError("invalid_origin", "The stored origin is not an origin.");
  }

  return origin.origin;
}

/**
 * Public HTTPS URL with no fragment, pinned to `expectedOrigin` when there is one.
 * Pass `null` for a URL never stored, not the URL's own origin: that would make the pin a tautology.
 */
export function validatePinnedHttpsEndpoint(
  input: string | URL,
  expectedOrigin: string | null,
): URL {
  const url = validatePublicWebUrl(input);

  if (url.protocol !== "https:") {
    throw new HostedEndpointError("blocked_scheme", "Hosted MCP endpoints must use HTTPS.");
  }

  if (url.hash !== "") {
    throw new HostedEndpointError(
      "malformed_url",
      "Hosted MCP endpoints cannot contain fragments.",
    );
  }

  if (expectedOrigin !== null && url.origin !== parseExpectedOrigin(expectedOrigin)) {
    throw new HostedEndpointError(
      "origin_mismatch",
      "The endpoint does not match its stored origin.",
    );
  }

  return url;
}

export type DnsLookupAll = (
  hostname: string,
  options: dns.LookupAllOptions,
  callback: (error: NodeJS.ErrnoException | null, addresses?: dns.LookupAddress[]) => void,
) => void;

const systemLookupAll: DnsLookupAll = (hostname, options, callback) => {
  dns.lookup(hostname, options, callback);
};

export function pinningLookup(
  hostname: string,
  options: dns.LookupOneOptions | dns.LookupAllOptions,
  callback: (
    error: NodeJS.ErrnoException | null,
    address?: string | dns.LookupAddress[],
    family?: number,
  ) => void,
  resolve: DnsLookupAll = systemLookupAll,
): void {
  resolve(
    hostname,
    { all: true, family: options.family ?? 0, hints: options.hints, order: "verbatim" },
    (error, addresses) => {
      if (error) {
        callback(error);

        return;
      }

      const list = addresses ?? [];
      const blocked = list.find((address) => isBlockedIp(address.address));

      if (blocked) {
        // SAFETY: Node network errors carry their machine-readable code on Error.
        const blockedError = new Error(
          `'${hostname}' resolves to a private or internal address (${blocked.address}).`,
        ) as NodeJS.ErrnoException;

        blockedError.code = BLOCKED_HOST_ERRNO;
        callback(blockedError);

        return;
      }

      const first = list[0];

      if (!first) {
        // SAFETY: Node network errors carry their machine-readable code on Error.
        const notFound = new Error(`'${hostname}' did not resolve.`) as NodeJS.ErrnoException;
        notFound.code = "ENOTFOUND";
        callback(notFound);

        return;
      }

      if ("all" in options && options.all) callback(null, list);
      else callback(null, first.address, first.family);
    },
  );
}

function asLookupFunction(resolve: DnsLookupAll): LookupFunction {
  return (hostname, options, callback) =>
    pinningLookup(
      hostname,
      options,
      (error, address, family) => {
        if (error) callback(error, "");
        else callback(null, address ?? "", family);
      },
      resolve,
    );
}

/**
 * Required, no default: owners differ. An MCP bundle holds a long-lived stream,
 * so its body timeout is `0`; `integrations.web.fetch` bounds every phase.
 */
export interface HostedDispatcherTimeouts {
  headersMs: number;
  /** Time between body chunks; `0` disables it. */
  bodyMs: number;
  connectMs: number;
}

export function createPinnedDispatcher(deps: {
  lookup?: DnsLookupAll;
  timeouts: HostedDispatcherTimeouts;
  /**
   * Required, no default (#1864): undici's `maxResponseSize`, in wire bytes per response. `null`
   * only when every response goes through {@link createGuardedFetch}, which caps the decoded body
   * per request. A wire cap there would also end a long-lived event stream.
   */
  maxResponseBytes: number | null;
}): Dispatcher {
  return new Agent({
    connect: {
      lookup: asLookupFunction(deps.lookup ?? systemLookupAll),
      timeout: deps.timeouts.connectMs,
    },
    headersTimeout: deps.timeouts.headersMs,
    bodyTimeout: deps.timeouts.bodyMs,
    ...(deps.maxResponseBytes === null ? {} : { maxResponseSize: deps.maxResponseBytes }),
  });
}

/**
 * The byte cap of one guarded response (#1864), counted on the decoded body, so a compressed
 * body cannot grow past it. Required, no default: callers differ, as with
 * {@link HostedDispatcherTimeouts}.
 */
export interface HostedResponseCap {
  /** A whole non-stream body. */
  bodyBytes: number;
  /**
   * One `text/event-stream` event. The stream as a whole has no cap: an MCP list-change stream
   * stays open for hours.
   */
  eventBytes: number;
}

/** Picks the cap of one request, for example by its JSON-RPC method. */
type HostedResponseCapRule = (request: HostedRequestFacts) => HostedResponseCap;

function responseTooLarge(limit: number, what: string): HostedEndpointError {
  return new HostedEndpointError(
    "response_too_large",
    `The endpoint sent ${what} larger than the ${limit}-byte cap.`,
  );
}

/** Error the stream when the total passes `limit`. */
function countBody(limit: number): TransformStream<Uint8Array, Uint8Array> {
  let total = 0;

  return new TransformStream({
    transform(chunk, controller) {
      total += chunk.byteLength;

      if (total > limit) {
        controller.error(responseTooLarge(limit, "a body"));

        return;
      }

      controller.enqueue(chunk);
    },
  });
}

const LF = 0x0a;

const CR = 0x0d;

/**
 * Error the stream when one server-sent event passes `limit`. An event ends at an empty line;
 * a line ends at CRLF, LF, or CR (the WHATWG event-stream grammar).
 */
function countEvents(limit: number): TransformStream<Uint8Array, Uint8Array> {
  let eventBytes = 0;
  let lineBytes = 0;
  let lastWasCr = false;

  return new TransformStream({
    transform(chunk, controller) {
      for (const byte of chunk) {
        if (byte === LF && lastWasCr) {
          lastWasCr = false;
          continue;
        }

        lastWasCr = byte === CR;

        if (byte === LF || byte === CR) {
          // An empty line dispatches the event, so the next event starts from zero.
          eventBytes = lineBytes === 0 ? 0 : eventBytes + 1;
          lineBytes = 0;
          continue;
        }

        lineBytes += 1;
        eventBytes += 1;

        if (eventBytes > limit) {
          controller.error(responseTooLarge(limit, "a stream event"));

          return;
        }
      }

      controller.enqueue(chunk);
    },
  });
}

/** The same response, with its body counted against `cap`. */
async function capResponse(response: Response, cap: HostedResponseCap): Promise<Response> {
  if (response.body === null) return response;

  const isEventStream = (response.headers.get("content-type") ?? "")
    .toLowerCase()
    .startsWith("text/event-stream");

  if (!isEventStream) {
    const declared = Number(response.headers.get("content-length"));

    // A declared length can lie, so the counter below still runs. This only fails early.
    if (Number.isFinite(declared) && declared > cap.bodyBytes) {
      await cancelResponse(response);

      throw responseTooLarge(cap.bodyBytes, "a body");
    }
  }

  const counted = new Response(
    response.body.pipeThrough(
      isEventStream ? countEvents(cap.eventBytes) : countBody(cap.bodyBytes),
    ),
    { status: response.status, statusText: response.statusText, headers: response.headers },
  );

  // `new Response` drops the URL; the OAuth helpers read it to resolve relative locations.
  Object.defineProperty(counted, "url", { value: response.url });

  return counted;
}

/**
 * No `dispatcher`: @types/node types it from `undici-types`, which the `undici`
 * `Dispatcher` does not satisfy. {@link dispatcherRequester} adds it back.
 */
type GuardedRequestInit = Omit<RequestInit, "dispatcher"> & { duplex?: "half" };

/** Sends one already-validated hop. */
export type GuardedFetchRequester = (input: string, init: GuardedRequestInit) => Promise<Response>;

export interface GuardedFetchOptions {
  requester: GuardedFetchRequester;
  /** Required, no default (#1864): a hostile endpoint can send a body of any size. */
  responseCap: HostedResponseCapRule;
  expectedOrigin?: string;
  maxRedirects?: number;
}

/** Route every hop through `dispatcher`, so its DNS pin and timeouts apply. */
export function dispatcherRequester(dispatcher: Dispatcher): GuardedFetchRequester {
  return (input, init) => {
    const withDispatcher: GuardedRequestInit & { dispatcher: unknown } = { ...init, dispatcher };

    // SAFETY: Node's fetch accepts undici's `dispatcher`; the DOM type only omits the key.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the DOM RequestInit type omits undici's dispatcher
    return globalThis.fetch(input, withDispatcher as RequestInit);
  };
}

export interface HostedRequestFacts {
  url: string;
  method: string;
  headers: Headers;
  body: RequestInit["body"];
  /** `undefined` when nobody supplied one. An explicit `null` detaches a `Request`'s signal, so keep it. */
  signal: AbortSignal | null | undefined;
}

/**
 * Flatten `Request` or `input + init` with native fetch precedence: `init` wins.
 * `init.headers` replaces, never merges. The signal check is `!== undefined`, so `null` is kept.
 * Unlike native, no signal is invented when none is supplied.
 */
export function requestFacts(
  input: string | URL | Request,
  init: RequestInit | undefined,
): HostedRequestFacts {
  const request = input instanceof Request ? input : null;
  const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
  const headers = init?.headers != null ? new Headers(init.headers) : new Headers(request?.headers);

  return {
    url,
    method: (init?.method ?? request?.method ?? "GET").toUpperCase(),
    headers,
    body: init?.body ?? request?.body ?? undefined,
    signal: init?.signal !== undefined ? init.signal : request?.signal,
  };
}

async function cancelResponse(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Cleanup must not hide the policy refusal.
  }
}

/**
 * A `fetch` that validates every hop before it is sent. With `expectedOrigin`
 * the whole chain is pinned to one stored origin (MCP protocol traffic);
 * without it any public HTTPS origin is allowed and credentials are stripped
 * when a redirect leaves the current origin (OAuth discovery).
 */
export function createGuardedFetch(options: GuardedFetchOptions): typeof globalThis.fetch {
  const expectedOrigin =
    options.expectedOrigin === undefined ? null : parseExpectedOrigin(options.expectedOrigin);

  const { requester, responseCap } = options;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  return async (input, init) => {
    const facts = requestFacts(input, init);
    const { url, method, headers, body, signal } = facts;
    const cap = responseCap(facts);

    const validate = (candidate: string | URL): URL =>
      validatePinnedHttpsEndpoint(candidate, expectedOrigin);

    let current = validate(url);

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const requestInit: GuardedRequestInit = {
        ...init,
        method,
        headers,
        // After `...init`, so a `Request`'s signal survives every hop.
        // Conditional because `exactOptionalPropertyTypes` refuses `undefined`.
        ...(signal !== undefined ? { signal } : {}),
        ...(body != null ? { body, duplex: "half" } : {}),
        redirect: "manual",
      };

      const response = await requester(current.href, requestInit);
      const location = response.headers.get("location");

      if (response.status < 300 || response.status >= 400 || !location) {
        return capResponse(response, cap);
      }

      if (init?.redirect === "manual") return capResponse(response, cap);

      await cancelResponse(response);

      if (method !== "GET" && method !== "HEAD") {
        throw new HostedEndpointError(
          "redirect_refused",
          `A redirected ${method} request is not replayed.`,
        );
      }

      if (hop === maxRedirects) {
        throw new HostedEndpointError(
          "too_many_redirects",
          "The endpoint redirected too many times.",
        );
      }

      const next = validate(new URL(location, current));

      if (next.origin !== current.origin) {
        stripHostedEndpointSensitiveHeaders(headers);
      }

      current = next;
    }

    throw new HostedEndpointError("too_many_redirects", "The endpoint redirected too many times.");
  };
}
