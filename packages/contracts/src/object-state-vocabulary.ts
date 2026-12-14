/**
 * The object-state vocabulary that `user-model.ts` names (ADR-0062), and the rule that says which
 * rows a vocabulary holds. A leaf module with no imports, so `user-model.ts` can name it without an
 * import cycle through `integration-objects.ts`.
 */

/**
 * How a key that an adapter reads from text finds its object. `prefix` is for an abbreviated sha,
 * which an exact lookup on the 40-hex key cannot find.
 */
export const OBJECT_KEY_MATCHES = ["exact", "prefix"] as const;

export type ObjectKeyMatch = (typeof OBJECT_KEY_MATCHES)[number];

/** The part of a vocabulary entry that {@link vocabularyRows} reads. It reads no kind definition. */
interface VocabularyRowsDef<KindDef> {
  readonly thingDomains: readonly string[];
  readonly kinds: Readonly<Record<string, KindDef>>;
}

/**
 * The rows that one vocabulary holds (ADR-0122 decision 3c, ADR-0141 decision 11). This is the one
 * owner of the domain rule. The SQL filter of the store and each JS check derive from it.
 * - `thing_domain`: each row whose thing key is on one of `domains`.
 * - `no_thing_key`: the vocabulary has no thing domains, so it holds each row with no thing key of
 *   one of `kinds` (the MCP health rows).
 */
export type VocabularyRows =
  | { readonly by: "thing_domain"; readonly domains: readonly [string, ...string[]] }
  | { readonly by: "no_thing_key"; readonly kinds: readonly string[] };

export function vocabularyRows<KindDef>(def: VocabularyRowsDef<KindDef>): VocabularyRows {
  const [first, ...rest] = def.thingDomains;

  return first === undefined
    ? { by: "no_thing_key", kinds: Object.keys(def.kinds) }
    : { by: "thing_domain", domains: [first, ...rest] };
}

/**
 * True when a thing key on `domain` fits the vocabulary. `null` is no thing key, which fits only a
 * vocabulary with no thing domains. This reads no kind.
 */
export function vocabularyHoldsDomain(rows: VocabularyRows, domain: string | null): boolean {
  return rows.by === "thing_domain"
    ? domain !== null && rows.domains.includes(domain)
    : domain === null;
}

/** True when the vocabulary holds a row with this thing domain and this kind. */
export function vocabularyHoldsRow(
  rows: VocabularyRows,
  row: { domain: string | null; kind: string },
): boolean {
  return (
    vocabularyHoldsDomain(rows, row.domain) &&
    (rows.by === "thing_domain" || rows.kinds.includes(row.kind))
  );
}

/**
 * Throws when two vocabularies share a thing domain. The vocabulary of a row is the first one that
 * holds it, so a shared domain gives one vocabulary all the rows of the other. Call it one time at
 * module load with the registry.
 */
export function assertThingDomainsDisjoint(
  defs: Readonly<Record<string, { readonly thingDomains: readonly string[] }>>,
): void {
  const ownerOf = new Map<string, string>();

  for (const [vocabulary, def] of Object.entries(defs)) {
    for (const domain of def.thingDomains) {
      const owner = ownerOf.get(domain);

      if (owner !== undefined) {
        throw new Error(
          `[object-state] the thing domain ${domain} is in the vocabularies ${owner} and ${vocabulary}`,
        );
      }

      ownerOf.set(domain, vocabulary);
    }
  }
}
