import {
  deliveryInstantOf,
  findObjectsByKey,
  findObjectsByNumber,
  findObjectsByReference,
  keyedObjectsOf,
  keysOfObjects,
  newestObjectFirst,
  objectColumns,
  objectKeyForms,
  objectKeyGaps,
  type DeliveryInstant,
  type ObjectRow,
} from "@alfred/assistant/connections";
import {
  canonicalizeGithubRepoFullName,
  enumGuard,
  formatThingCursor,
  getObjectDef,
  isObjectVocabulary,
  OBJECT_STATE_CATEGORIES,
  objectVocabularyOf,
  parseEmailAddress,
  parseGithubPullRequestUrl,
  parseThingCursor,
  type GetThingResult,
  type ListThingsInput,
  type StateCategory,
  type ThingCursor,
  type ThingKeyOutput,
  type ThingKindLine,
  type ThingList,
  type ThingMatches,
  type ThingOutput,
} from "@alfred/contracts";
import { db } from "@alfred/db";
import { integrationObjects, notes, type Note } from "@alfred/db/schemas";
import { and, desc, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { currentNotesOf } from "./note-reads";
import { formatThingRef, parseThingRef, type ThingRefParts } from "./thing-ref";

/**
 * The readers of things (docs/theory/run-surface.md section 6, memory.md section 6.2). They read two
 * stores: the provider objects, and the header of each Note about a thing with no owner.
 *
 * - A kind is data. It comes from the row, not from the registry.
 * - The `source` of a thing owns it. It comes from the domain of the key, so it does not change.
 *   `factSource` is the source of the newest fact, and a later fact can change it.
 * - A repository has no row. It is the `repo` of the rows in it, so its state is null.
 * - An MCP health row has no thing key, so it is not a thing (ADR-0141 decision 11).
 * - A Note about a thing that a source owns has no kind. No writer makes one yet, and no reader here
 *   gives it.
 * - A name goes out as the source wrote it. A tool result has its own boundary (untrusted-text.md
 *   section 2 rule 6).
 */

/** The most candidates of one source and kind in a match. `cut` gives the total. */
const MATCHES_PER_KIND = 5;

/**
 * The least `strict_word_similarity` of a near spelling. "alfrd" gives 0.44 for "alfred". The
 * Postgres default for a word, 0.6, misses one wrong letter in a short name. A longer name is a title
 * with common words, such as "fix the tool", so it must have the default.
 */
const NEAR_SPELLING = 0.4;

const NEAR_TITLE = 0.6;

/** The most words of a name that is not a title. */
const NAME_WORDS = 3;

/** One different letter in a shorter name gives a different word: "fix" is not "fixed". */
const NEAR_LENGTH = 4;

const GITHUB_DOMAIN = "github.com";

const REPOSITORY = { source: "github", kind: "repository" } as const;

const isStateCategory = enumGuard(OBJECT_STATE_CATEGORIES);

/** Who owns a row, from the domain of its key. An unknown domain names itself. */
function ownerOf({ domain, kind }: Pick<ObjectRow, "domain" | "kind">): string {
  const owner = objectVocabularyOf({ domain, kind }) ?? domain;

  // The CHECK `integration_objects_thing_key_pair` gives each row with a key a domain.
  if (owner === null) throw new Error("[things] a row with a key has no domain");

  return owner;
}

/** The rows that {@link ownerOf} gives to `source`. */
const ownedBy = (source: string): SQL =>
  inArray(
    integrationObjects.domain,
    isObjectVocabulary(source) ? [...getObjectDef(source).thingDomains] : [source],
  );

/** The key in the form that a person reads: `owner/repo#12`, or the URL with no scheme. */
function identityOf(key: string): string {
  const pull = parseGithubPullRequestUrl(key);

  return pull ? `${pull.repoFullName}#${pull.number}` : key.replace(/^https:\/\//, "");
}

function categoryOf(value: string): StateCategory {
  if (!isStateCategory(value)) throw new Error(`[things] unknown state category "${value}"`);

  return value;
}

function objectThing(row: ObjectRow): ThingOutput {
  const source = ownerOf(row);

  return {
    ref: formatThingRef({ source, kind: row.kind, identity: identityOf(row.key ?? "") }),
    source,
    kind: row.kind,
    name: row.title,
    happenedAt: row.stateDeliveredAt?.toISOString() ?? null,
    owner: "provider",
    author: "source",
    state: { category: categoryOf(row.stateCategory), native: row.nativeState },
    factSource: row.source,
    ...(row.repo === null ? {} : { repository: row.repo }),
    ...(row.url === null ? {} : { url: row.url }),
  };
}

const repositoryThing = (fullName: string, happenedAt: Date | null): ThingOutput => ({
  ref: formatThingRef({ ...REPOSITORY, identity: fullName }),
  ...REPOSITORY,
  name: fullName,
  happenedAt: happenedAt?.toISOString() ?? null,
  owner: "provider",
  author: "source",
  state: null,
  factSource: null,
  url: `https://github.com/${fullName}`,
});

const repositoryKeys = (fullName: string): ThingKeyOutput[] =>
  [`https://github.com/${fullName}`, fullName].map((key) => ({ domain: GITHUB_DOMAIN, key }));

/**
 * The newest stored fact of a group. `max` has no column type, so the column decodes the text of the
 * driver. SQL gives null when no row of the group has a time.
 */
const newestFact: SQL<Date | null> = sql`max(${integrationObjects.stateDeliveredAt})`.mapWith(
  integrationObjects.stateDeliveredAt,
);

/** The repositories of the stored rows. GitHub names are not case-sensitive, so the case folds. */
const repositoriesOf = (userId: string) =>
  db()
    .select({
      fullName: sql<string>`lower(${integrationObjects.repo})`.as("full_name"),
      happenedAt: newestFact.as("happened_at"),
      at: deliveryInstantOf(sql`max(${integrationObjects.stateDeliveredAt})`).as("at"),
    })
    .from(integrationObjects)
    .where(and(keyedObjectsOf(userId), isNotNull(integrationObjects.repo)))
    .groupBy(sql`lower(${integrationObjects.repo})`);

type NoteKeyColumn = Note["thingKeys"][number];

/** The scope and the identity of a Note key. The scope of the user's own words is `user`. */
function noteIdentity({ domain, key }: NoteKeyColumn): Omit<ThingRefParts, "kind"> {
  if (domain === null) return { source: "user", identity: key.replace(/^words:/, "") };

  return { source: parseEmailAddress(key) === null ? domain : "mail", identity: key };
}

type ThingNote = Pick<Note, "id" | "noteId" | "title" | "names" | "thingKeys" | "createdAt"> & {
  kind: string;
  at: DeliveryInstant | null;
};

/** The current Notes about a thing with no owner. There are few, so each read takes them all. */
async function thingNotesOf(userId: string): Promise<ThingNote[]> {
  const rows = await db()
    .select({
      id: notes.id,
      noteId: notes.noteId,
      title: notes.title,
      names: notes.names,
      thingKeys: notes.thingKeys,
      createdAt: notes.createdAt,
      kind: notes.thingKind,
      at: deliveryInstantOf(notes.createdAt),
    })
    .from(notes)
    .where(and(currentNotesOf(userId), eq(notes.subject, "thing")))
    .orderBy(desc(notes.createdAt), desc(notes.id));

  return rows.flatMap(({ kind, ...row }) => (kind === null ? [] : [{ ...row, kind }]));
}

function noteThing(note: ThingNote): ThingOutput {
  const [first] = note.thingKeys;

  // The CHECK `notes_thing_header` gives each thing a key.
  const { source, identity } = first
    ? noteIdentity(first)
    : { source: "user", identity: note.title };

  return {
    ref: formatThingRef({ source, kind: note.kind, identity }),
    source,
    kind: note.kind,
    name: note.title,
    happenedAt: note.createdAt.toISOString(),
    owner: "none",
    author: "alfred",
    noteRef: note.noteId,
  };
}

// ---------------------------------------------------------------------------
// match
// ---------------------------------------------------------------------------

/** From the weakest to the strongest. */
const MATCHES = ["similar", "part", "exact", "key"] as const;

/** A thing that the query can name. The text goes into the query of a name, in one form. */
interface Candidate {
  thing: ThingOutput;
  /** Null for a row, which reads its keys only when it is in the result. */
  keys: ThingKeyOutput[] | null;
  rowId: string | null;
  names: string[];
}

interface Match {
  candidate: Candidate;
  rank: number;
  /** In one rank, a larger value is a better match. */
  fit: number;
}

/** The words of a text, in lower case, with one space between them. */
const wordsOf = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const holdsWords = (text: string, words: string): boolean => ` ${text} `.includes(` ${words} `);

const withoutWords = (text: string, words: string): string =>
  ` ${text} `.replaceAll(` ${words} `, "  ").replace(/ +/g, " ").trim();

const rowCandidate = (row: ObjectRow): Candidate => ({
  thing: objectThing(row),
  keys: null,
  rowId: row.id,
  names: row.title === null ? [] : [row.title],
});

/** The most references that one query reads. */
const REFERENCES_MAX = 20;

/** A word with no punctuation around it. */
const bareWord = (word: string): string =>
  word
    .replace(/^[^\p{L}\p{N}#]+/u, "")
    .replace(/(?:['’]s)?[^\p{L}\p{N}]+$/u, "")
    .replace(/['’]s$/u, "");

/**
 * The words of a kind and a number, such as `#12`, `web#12`, `PR 12`, or `pull request #12`. The kind
 * of the row gives its own words and their first letters. Thus "3 open todos" does not name a pull
 * request with the number 3.
 */
function saysNumber(query: string, { kind, repo, number }: ObjectRow & { number: string }) {
  const words = kind.split("_");
  const kindWords = [words.join(" "), words.map((word) => word[0]).join("")].join("|");

  const said = new RegExp(
    `(?:(?<scope>[\\w./-]*)#|(?<![\\p{L}\\p{N}])(?:${kindWords})s?\\s*#?)${number}(?![\\p{L}\\p{N}])`,
    "iu",
  ).exec(query);

  if (!said) return null;

  const { scope = "" } = said.groups ?? {};

  const inScope =
    scope === "" || `/${repo ?? ""}`.toLowerCase().endsWith(`/${scope.toLowerCase()}`);

  return inScope ? { word: said[0], scoped: scope !== "" } : null;
}

/**
 * The things that the query refers to by a key, and the query without those words. A reference is
 * exact or it is not there, so it brings no near candidate.
 */
async function readReferences(userId: string, query: string, known: readonly Candidate[]) {
  const words = [...new Set(query.split(/\s+/).map(bareWord))]
    .filter((word) => /[\d/#@._:-]/.test(word) && !/^#?\d{1,5}$/.test(word))
    .slice(0, REFERENCES_MAX);

  const [byWord, byNumber] = await Promise.all([
    Promise.all(
      words.map(async (word) => {
        const forms = [...objectKeyForms(word), word.toLowerCase()];

        const named = known.filter(({ keys }) =>
          keys?.some(({ key }) => forms.includes(key) || forms.includes(key.toLowerCase())),
        );

        return {
          word,
          scoped: true,
          found: [...named, ...(await findObjectsByReference(userId, word)).map(rowCandidate)],
        };
      }),
    ),
    findObjectsByNumber(userId, [...new Set(query.match(/\d{1,9}/g))]),
  ]);

  const numbered = byNumber.flatMap((row) => {
    const said = saysNumber(query, row);

    return said ? [{ ...said, found: [rowCandidate(row)] }] : [];
  });

  const hits = [...byWord, ...numbered].filter(({ found }) => found.length > 0);

  // The longest first, so `acme/web#12` goes before `acme/web`.
  const rest = hits
    .map(({ word }) => word)
    .toSorted((a, b) => b.length - a.length)
    .reduce((text, word) => text.replaceAll(word, " "), query);

  const gaps = [...new Set(words.flatMap(objectKeyGaps))];

  return { hits, rest, gaps };
}

/** The candidates with a spelling that is near the words. `pg_trgm` compares them. */
async function nearNames(candidates: readonly Candidate[], asked: string): Promise<Match[]> {
  if (asked === "") return [];

  const names = candidates.flatMap((candidate, place) =>
    candidate.names
      .map(wordsOf)
      .filter((name) => name.length >= NEAR_LENGTH)
      .map((name) => ({
        place,
        name,
        least: name.split(" ").length > NAME_WORDS ? NEAR_TITLE : NEAR_SPELLING,
      })),
  );

  const { rows } = await db().execute<{ place: number; fit: number }>(sql`
    select place, max(similarity(name, ${asked}))::float8 as fit
      from jsonb_to_recordset(${JSON.stringify(names)}::jsonb) as one(place int, name text, least float8)
     where strict_word_similarity(name, ${asked}) >= least
     group by place
  `);

  return rows.flatMap(({ place, fit }) => {
    const candidate = candidates[place];

    return candidate ? [{ candidate, rank: MATCHES.indexOf("similar"), fit }] : [];
  });
}

/**
 * The candidates that a name gives. `exact`: the words hold the full name, and the longest name is
 * the best. `part`: the name holds all the words, and the shortest name is the best. A word that an
 * exact name used gives no near spelling. Thus `99Yash/alfred` does not bring `99Yash/blog`.
 */
async function readNames(
  candidates: readonly Candidate[],
  { rest, hits }: Awaited<ReturnType<typeof readReferences>>,
): Promise<Match[]> {
  const asked = wordsOf(rest);

  if (asked === "") return [];

  let left = asked;
  const others: Candidate[] = [];

  const named = candidates.flatMap((candidate): Match[] => {
    const names = candidate.names.map(wordsOf).filter((name) => name !== "");
    const full = names.filter((name) => holdsWords(asked, name));
    // After a reference, the other words are not a part of a name: "the" in "the web PR 12".
    const holding = hits.length > 0 ? [] : names.filter((name) => holdsWords(name, asked));

    if (full.length > 0) {
      left = full.reduce(withoutWords, left);

      return [
        {
          candidate,
          rank: MATCHES.indexOf("exact"),
          fit: Math.max(...full.map((name) => name.length)),
        },
      ];
    }

    if (holding.length > 0) {
      return [
        {
          candidate,
          rank: MATCHES.indexOf("part"),
          fit: -Math.min(...holding.map((name) => name.length)),
        },
      ];
    }

    others.push(candidate);

    return [];
  });

  return [...named, ...(await nearNames(others, left))];
}

/**
 * Each thing that the query can mean, by a reference or by a name, the best match first. Code finds
 * the candidates, and the model decides which one fits. These rules keep the result small:
 *
 * - The strongest match uses a word, and then no weaker match can use it.
 * - A plain word is not a reference, and a reference is never near.
 * - A repository stands for the things in it. Its name does not give each pull request.
 * - A kind with the strongest match gives five candidates. Each other kind gives one. `cut` counts
 *   the others, so the result never hides a kind.
 */
export async function matchThings(userId: string, query: string): Promise<ThingMatches> {
  const [objects, repositories, thingNotes] = await Promise.all([
    db()
      .select(objectColumns)
      .from(integrationObjects)
      .where(and(keyedObjectsOf(userId), isNotNull(integrationObjects.title)))
      .orderBy(...newestObjectFirst),
    repositoriesOf(userId).orderBy(sql`happened_at desc nulls last`),
    thingNotesOf(userId),
  ]);

  const known: Candidate[] = [
    ...repositories.map(({ fullName, happenedAt }) => ({
      thing: repositoryThing(fullName, happenedAt),
      keys: repositoryKeys(fullName),
      rowId: null,
      names: [fullName, fullName.split("/").at(-1) ?? fullName],
    })),
    ...thingNotes.map((note) => ({
      thing: noteThing(note),
      keys: note.thingKeys,
      rowId: null,
      names: [
        note.title,
        ...note.names,
        ...note.thingKeys.map((key) => noteIdentity(key).identity),
      ],
    })),
  ];

  const references = await readReferences(userId, query, known);
  const names = await readNames([...known, ...objects.map(rowCandidate)], references);

  // "alfred PR 12" names a repository, so the PR 12 of a different repository is not a candidate.
  const said = new Set(
    [
      ...references.hits.flatMap(({ found }) => found),
      ...names.filter(({ rank }) => MATCHES[rank] === "exact").map(({ candidate }) => candidate),
    ].flatMap(({ thing }) => (thing.kind === REPOSITORY.kind ? [thing.name] : [])),
  );

  const isInSaid = ({ thing }: Candidate): boolean =>
    "repository" in thing && said.has(thing.repository.toLowerCase());

  const loose = references.hits.flatMap(({ scoped, found }) => (scoped ? [] : found));
  const exact = references.hits.flatMap(({ scoped, found }) => (scoped ? found : []));
  const looseInSaid = loose.filter(isInSaid);
  const matches = new Map<string, Match>();

  for (const candidate of [...exact, ...(looseInSaid.length > 0 ? looseInSaid : loose)]) {
    matches.set(candidate.thing.ref, { candidate, rank: MATCHES.indexOf("key"), fit: 0 });
  }

  for (const match of names.toSorted((a, b) => b.rank - a.rank || b.fit - a.fit)) {
    if (!matches.has(match.candidate.thing.ref)) matches.set(match.candidate.thing.ref, match);
  }

  const ranked = [...matches.values()];
  const best = ranked[0]?.rank;

  const groups = Map.groupBy(ranked, ({ candidate: { thing } }) =>
    JSON.stringify([thing.source, thing.kind]),
  );

  const shown = new Set(
    [...groups.values()].flatMap((group) =>
      group.slice(0, group[0]?.rank === best ? MATCHES_PER_KIND : 1),
    ),
  );

  const objectKeys = await keysOfObjects(
    userId,
    [...shown].flatMap(({ candidate: { rowId } }) => rowId ?? []),
  );

  return {
    items: ranked.flatMap((match) => {
      const { thing, keys, rowId } = match.candidate;
      const label = MATCHES[match.rank];

      return shown.has(match) && label
        ? [{ match: label, thing, keys: keys ?? objectKeys.get(rowId ?? "") ?? [] }]
        : [];
    }),
    cut: [...groups.values()].flatMap((group) => {
      const [first] = group;

      return first && group.some((match) => !shown.has(match))
        ? [
            {
              source: first.candidate.thing.source,
              kind: first.candidate.thing.kind,
              total: group.length,
            },
          ]
        : [];
    }),
    ...(references.gaps.length > 0 ? { gaps: references.gaps } : {}),
  };
}

// ---------------------------------------------------------------------------
// kinds
// ---------------------------------------------------------------------------

/** One line for each source and kind that has a stored thing. */
export async function thingKinds(userId: string): Promise<ThingKindLine[]> {
  const [objects, repositories, thingNotes] = await Promise.all([
    db()
      .select({
        domain: integrationObjects.domain,
        kind: integrationObjects.kind,
        count: sql<number>`count(*)::int`,
        named: sql<number>`count(${integrationObjects.title})::int`,
        newest: newestFact,
      })
      .from(integrationObjects)
      .where(keyedObjectsOf(userId))
      .groupBy(integrationObjects.domain, integrationObjects.kind),
    repositoriesOf(userId),
    thingNotesOf(userId),
  ]);

  const counts = [
    ...objects.map((row) => ({ ...row, source: ownerOf(row) })),
    ...repositories.map(({ happenedAt }) => ({
      ...REPOSITORY,
      count: 1,
      named: 1,
      newest: happenedAt,
    })),
    ...thingNotes.map((note) => ({
      source: noteThing(note).source,
      kind: note.kind,
      count: 1,
      named: 1,
      newest: note.createdAt,
    })),
  ];

  // One source can have more than one domain (`vercel.com` and `vercel.app`).
  const lines = new Map<string, ThingKindLine>();

  for (const { source, kind, count, named, newest } of counts) {
    const id = JSON.stringify([source, kind]);
    const line = lines.get(id);
    const times = [line?.newestFactAt, newest?.toISOString()].filter((at) => at != null);

    lines.set(id, {
      source,
      kind,
      count: (line?.count ?? 0) + count,
      named: (line?.named ?? 0) + named,
      newestFactAt: times.toSorted().at(-1) ?? null,
    });
  }

  return [...lines.values()].toSorted(
    (a, b) => a.source.localeCompare(b.source) || a.kind.localeCompare(b.kind),
  );
}

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

/** One thing with its place in a list: the exact instant, then the id. */
interface PlacedThing {
  place: ThingCursor;
  thing: ThingOutput;
}

/** The order of a list: the newest first, a thing with no time last, then the id from the end. */
function comparePlaces(a: ThingCursor, b: ThingCursor): number {
  if (a.at !== b.at) {
    if (a.at === null) return 1;

    if (b.at === null) return -1;

    return a.at > b.at ? -1 : 1;
  }

  return a.id === b.id ? 0 : a.id > b.id ? -1 : 1;
}

/** {@link comparePlaces} in SQL: the rows after the cursor. */
function rowsAfter({ at, id }: ThingCursor): SQL {
  const time = integrationObjects.stateDeliveredAt;
  const later = sql`${integrationObjects.id} collate "C" < ${id}`;

  return at === null
    ? sql`(${time} is null and ${later})`
    : sql`(${time} is null or ${time} < ${at}::timestamptz or (${time} = ${at}::timestamptz and ${later}))`;
}

/**
 * One page of the things that pass each filter, the newest first. A thing that gets a new fact
 * between two pages moves to the start, so the next page does not have it.
 */
export async function listThings(
  userId: string,
  { source, kind, state, repository, limit, cursor }: ListThingsInput,
): Promise<ThingList> {
  const after = cursor === undefined ? null : parseThingCursor(cursor);

  const filter = and(
    keyedObjectsOf(userId),
    source ? ownedBy(source) : undefined,
    kind ? eq(integrationObjects.kind, kind) : undefined,
    state ? eq(integrationObjects.stateCategory, state) : undefined,
    repository ? sql`lower(${integrationObjects.repo}) = ${repository.toLowerCase()}` : undefined,
  );

  // A repository and a Note thing have no state, and neither one is in a repository.
  const stateless = state === undefined && repository === undefined;

  const [objects, counted, repositories, thingNotes] = await Promise.all([
    db()
      .select({ ...objectColumns, at: deliveryInstantOf(integrationObjects.stateDeliveredAt) })
      .from(integrationObjects)
      .where(and(filter, after ? rowsAfter(after) : undefined))
      .orderBy(...newestObjectFirst)
      .limit(limit + 1),
    db()
      .select({ count: sql<number>`count(*)::int` })
      .from(integrationObjects)
      .where(filter),
    stateless ? repositoriesOf(userId) : [],
    stateless ? thingNotesOf(userId) : [],
  ]);

  const others: PlacedThing[] = [
    ...repositories.map(({ fullName, happenedAt, at }) => ({
      place: { at, id: fullName },
      thing: repositoryThing(fullName, happenedAt),
    })),
    ...thingNotes.map((note) => ({
      place: { at: note.at, id: note.id },
      thing: noteThing(note),
    })),
  ].filter(
    ({ thing }) =>
      (source === undefined || thing.source === source) &&
      (kind === undefined || thing.kind === kind),
  );

  const left = [
    ...objects.map(({ at, ...row }) => ({ place: { at, id: row.id }, thing: objectThing(row) })),
    ...others.filter(({ place }) => after === null || comparePlaces(place, after) > 0),
  ].toSorted((a, b) => comparePlaces(a.place, b.place));

  const page = left.slice(0, limit);
  const last = page.at(-1);

  return {
    items: page.map(({ thing }) => thing),
    total: (counted[0]?.count ?? 0) + others.length,
    next: left.length > limit && last ? formatThingCursor(last.place) : null,
  };
}

// ---------------------------------------------------------------------------
// get
// ---------------------------------------------------------------------------

/** The most candidates that a shared key gives. `total` counts all of them. */
const AMBIGUOUS_CANDIDATES = 10;

/** The `owner/repo` that an identity names, as a name or as a GitHub URL. */
const repositoryName = (identity: string): string | null =>
  canonicalizeGithubRepoFullName(
    identity.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, "").replace(/\/+$/, ""),
  );

/** The user's own words name a thing in any case. Each other key is exact. */
const isOwnWords = ({ domain, key }: NoteKeyColumn, text: string): boolean =>
  domain === null &&
  [key, noteIdentity({ domain, key }).identity].some(
    (words) => words.toLowerCase() === text.toLowerCase(),
  );

/** What one text names: the rows, the Notes, and the repository. */
interface Named {
  objects: ObjectRow[];
  /** Counts each row, also the ones after the limit. */
  objectTotal: number;
  thingNotes: ThingNote[];
  repository: { fullName: string; holds: Awaited<ReturnType<typeof repositoryHolds>> } | null;
}

const countOf = ({ objectTotal, thingNotes, repository }: Named): number =>
  objectTotal + thingNotes.length + (repository ? 1 : 0);

async function repositoryOf(userId: string, text: string): Promise<Named["repository"]> {
  const fullName = repositoryName(text);
  const holds = fullName === null ? [] : await repositoryHolds(userId, fullName);

  return fullName === null || holds.length === 0 ? null : { fullName, holds };
}

/** The thing of a ref. The kind and the source must fit, and only the key of the thing counts. */
async function namedByRef(
  userId: string,
  { source, kind, identity }: ThingRefParts,
): Promise<Named> {
  const [objects, allNotes, repository] = await Promise.all([
    findObjectsByKey(userId, objectKeyForms(identity), {
      by: "thing_key",
      where: and(ownedBy(source), eq(integrationObjects.kind, kind)),
      limit: AMBIGUOUS_CANDIDATES,
    }),
    thingNotesOf(userId),
    source === REPOSITORY.source && kind === REPOSITORY.kind
      ? repositoryOf(userId, identity)
      : null,
  ]);

  return {
    objects: objects.rows,
    objectTotal: objects.total,
    thingNotes: allNotes.filter(
      (note) =>
        note.kind === kind &&
        note.thingKeys.some((key) => {
          const own = noteIdentity(key);

          return own.source === source && own.identity === identity;
        }),
    ),
    repository,
  };
}

/** Each thing that has the text as one of its keys. */
async function namedByKey(userId: string, text: string): Promise<Named> {
  const forms = objectKeyForms(text);

  const [objects, allNotes, repository] = await Promise.all([
    findObjectsByKey(userId, forms, { by: "any", limit: AMBIGUOUS_CANDIDATES }),
    thingNotesOf(userId),
    repositoryOf(userId, text),
  ]);

  return {
    objects: objects.rows,
    objectTotal: objects.total,
    thingNotes: allNotes.filter((note) =>
      note.thingKeys.some((key) => forms.includes(key.key) || isOwnWords(key, text)),
    ),
    repository,
  };
}

/**
 * One thing by its ref, or by any of its keys. An exact ref comes first, so a key that has the form of
 * a ref never hides one. Things can share a key, such as a sha, and then each one is a candidate.
 */
export async function getThing(userId: string, ref: string): Promise<GetThingResult> {
  const parts = parseThingRef(ref);
  const byRef = parts ? await namedByRef(userId, parts) : null;

  if (byRef && countOf(byRef) > 0) return openNamed(userId, byRef);

  const opened = await openNamed(userId, await namedByKey(userId, ref));
  const gaps = objectKeyGaps(ref);

  return gaps.length ? { ...opened, gaps } : opened;
}

/** The one thing, or each candidate. */
async function openNamed(userId: string, named: Named): Promise<GetThingResult> {
  const total = countOf(named);
  const { objects, thingNotes, repository } = named;

  const inRepository = repository && {
    thing: repositoryThing(
      repository.fullName,
      repository.holds.reduce<Date | null>(
        (newest, { newestAt }) =>
          newest === null || (newestAt !== null && newestAt > newest) ? newestAt : newest,
        null,
      ),
    ),
    keys: repositoryKeys(repository.fullName),
    holds: repository.holds.map(({ newestAt: _newestAt, domain, state, ...line }) => ({
      source: ownerOf({ domain, kind: line.kind }),
      ...line,
      state: categoryOf(state),
    })),
  };

  if (total > 1) {
    return {
      status: "ambiguous",
      candidates: [
        ...(inRepository ? [inRepository.thing] : []),
        ...thingNotes.map(noteThing),
        ...objects.map(objectThing),
      ].slice(0, AMBIGUOUS_CANDIDATES),
      total,
    };
  }

  if (inRepository) return { status: "found", ...inRepository };

  const [note] = thingNotes;

  if (note) return { status: "found", thing: noteThing(note), keys: note.thingKeys };

  const [row] = objects;

  if (!row) return { status: "not_found" };

  return {
    status: "found",
    thing: objectThing(row),
    keys: (await keysOfObjects(userId, [row.id])).get(row.id) ?? [],
  };
}

const repositoryHolds = (userId: string, fullName: string) =>
  db()
    .select({
      domain: integrationObjects.domain,
      kind: integrationObjects.kind,
      state: integrationObjects.stateCategory,
      count: sql<number>`count(*)::int`,
      newestAt: newestFact,
    })
    .from(integrationObjects)
    .where(and(keyedObjectsOf(userId), sql`lower(${integrationObjects.repo}) = ${fullName}`))
    .groupBy(integrationObjects.domain, integrationObjects.kind, integrationObjects.stateCategory)
    .orderBy(integrationObjects.domain, integrationObjects.kind, integrationObjects.stateCategory);
