/**
 * The ref of a thing: `source:kind:identity` (docs/theory/run-surface.md section 6). This is the one
 * writer and the one reader of the form.
 *
 * - `source` owns the thing. It comes from the domain of the thing key, so a fact from a different
 *   source does not change the ref.
 * - `kind` is open text (`other: artist/writer`). A `%` and a `:` in it are escaped, so the first two
 *   colons always end the source and the kind.
 * - `identity` is the rest, as written. It can hold a colon.
 */
export interface ThingRefParts {
  source: string;
  kind: string;
  identity: string;
}

const escapeKind = (kind: string): string => kind.replaceAll("%", "%25").replaceAll(":", "%3A");

const unescapeKind = (kind: string): string => kind.replaceAll("%3A", ":").replaceAll("%25", "%");

export const formatThingRef = ({ source, kind, identity }: ThingRefParts): string =>
  `${source}:${escapeKind(kind)}:${identity}`;

/** `null` for a text that is not a ref, such as a URL. A key with two colons also gives parts. */
export function parseThingRef(text: string): ThingRefParts | null {
  const [, source, kind, identity] = /^([^:/\s]+):([^:]+):(.+)$/s.exec(text) ?? [];

  // `https://host:8080/a` has two colons, and its scheme is not a source.
  if (!source || !kind || !identity || kind.startsWith("//")) return null;

  return { source, kind: unescapeKind(kind), identity };
}
