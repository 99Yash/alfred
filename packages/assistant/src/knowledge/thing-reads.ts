import { untrustedText } from "@alfred/ai";
import {
  canonicalizeGithubPullRequestUrl,
  canonicalizeGithubRepoFullName,
  enumGuard,
  getObjectDef,
  OBJECT_STATE_CATEGORIES,
  OBJECT_VOCABULARIES,
  parseGithubPullRequestUrl,
  type GetThingResult,
  type ListThingsInput,
  type StateCategory,
  type ThingKindLine,
  type ThingList,
  type ThingMatches,
  type ThingOutput,
} from "@alfred/contracts";
import { thingKey } from "@alfred/contracts/thing-key";
import { db } from "@alfred/db";
import { integrationObjectKeys, integrationObjects, notes, type Note } from "@alfred/db/schemas";
import { and, desc, eq, isNotNull, sql, type SQL } from "drizzle-orm";
import { currentNotesOf } from "./note-reads";

/**
 * The readers of things (docs/theory/run-surface.md section 6, memory.md section 6.2). They read two
 * stores: the provider objects, and the header of each Note about a thing with no owner.
 *
 * - A kind is data. It comes from the row, not from the registry.
 * - A repository has no row. It is the `repo` of the rows in it, so its state is null.
 * - An MCP health row has no thing key, so it is not a thing (ADR-0141 decision 11).
 * - A Note about a thing that a source owns has no kind. No writer makes one yet, and no reader here
 *   gives it.
 */

/** The most candidates of one source and kind in a match. `cut` gives the total. */
const MATCHES_PER_KIND = 5;

/**
 * The least `strict_word_similarity` of a near spelling. "alfrd" gives 0.44 for "alfred". The
 * Postgres default for a word, 0.6, misses one wrong letter in a short name.
 */
const NEAR_SPELLING = 0.4;

const REPOSITORY = { source: "github", kind: "repository" } as const;

const isStateCategory = enumGuard(OBJECT_STATE_CATEGORIES);

/** The vocabulary of a row, from the domain of its key. An unknown domain names itself. */
const objectSource: SQL<string> = sql`case ${sql.join(
  OBJECT_VOCABULARIES.flatMap((vocabulary) =>
    getObjectDef(vocabulary).thingDomains.map(
      (domain) => sql`when ${integrationObjects.domain} = ${domain} then ${vocabulary}`,
    ),
  ),
  sql` `,
)} else ${integrationObjects.domain} end`;

/** The name that the source gives. Vercel names the project of a deployment. */
const objectName = sql<
  string | null
>`coalesce(${integrationObjects.title}, ${integrationObjects.attributes} ->> 'project_name')`;

const objectFields = {
  id: integrationObjects.id,
  source: objectSource.as("source"),
  kind: integrationObjects.kind,
  key: integrationObjects.key,
  name: objectName.as("name"),
  stateCategory: integrationObjects.stateCategory,
  nativeState: integrationObjects.nativeState,
  repo: integrationObjects.repo,
  url: integrationObjects.url,
  happenedAt: integrationObjects.stateDeliveredAt,
};

interface ObjectFields {
  source: string;
  kind: string;
  key: string | null;
  name: string | null;
  stateCategory: string;
  nativeState: string | null;
  repo: string | null;
  url: string | null;
  happenedAt: Date | null;
}

const objectsOf = (userId: string): SQL | undefined =>
  and(eq(integrationObjects.userId, userId), isNotNull(integrationObjects.key));

/** A row with no time comes last. Postgres puts it first in a plain `desc`. */
const newestFirst = [
  sql`${integrationObjects.stateDeliveredAt} desc nulls last`,
  desc(integrationObjects.id),
];

const refOf = (source: string, kind: string, identity: string): string =>
  `${source}:${kind}:${identity}`;

/** The key in the form that a person reads: `owner/repo#12`, or the URL with no scheme. */
function identityOf(key: string): string {
  const pull = parseGithubPullRequestUrl(key);

  return pull ? `${pull.repoFullName}#${pull.number}` : key.replace(/^https:\/\//, "");
}

const sourceText = (text: string): string =>
  untrustedText({ source: "integration", field: "thing_name" }, text);

function categoryOf(value: string): StateCategory {
  if (!isStateCategory(value)) throw new Error(`[things] unknown state category "${value}"`);

  return value;
}

function objectThing(row: ObjectFields): ThingOutput {
  return {
    ref: refOf(row.source, row.kind, identityOf(row.key ?? "")),
    source: row.source,
    kind: row.kind,
    name: row.name === null ? null : sourceText(row.name),
    happenedAt: row.happenedAt?.toISOString() ?? null,
    owner: "provider",
    author: "source",
    state: { category: categoryOf(row.stateCategory), native: row.nativeState },
    ...(row.repo === null ? {} : { repository: row.repo }),
    ...(row.url === null ? {} : { url: row.url }),
  };
}

const repositoryThing = (fullName: string, happenedAt: Date | null): ThingOutput => ({
  ref: refOf(REPOSITORY.source, REPOSITORY.kind, fullName),
  ...REPOSITORY,
  name: sourceText(fullName),
  happenedAt: happenedAt?.toISOString() ?? null,
  owner: "provider",
  author: "source",
  state: null,
  url: `https://github.com/${fullName}`,
});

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
    })
    .from(integrationObjects)
    .where(and(objectsOf(userId), isNotNull(integrationObjects.repo)))
    .groupBy(sql`lower(${integrationObjects.repo})`);

type NoteKeyColumn = Note["thingKeys"][number];

interface NoteIdentity {
  source: string;
  identity: string;
}

/** The scope and the identity of a Note key. The scope of the user's own words is `user`. */
function noteIdentity({ domain, key }: NoteKeyColumn): NoteIdentity {
  if (domain === null) return { source: "user", identity: key.replace(/^words:/, "") };

  return key.includes("@") ? { source: "mail", identity: key } : { source: domain, identity: key };
}

type ThingNote = Pick<Note, "noteId" | "title" | "names" | "thingKeys" | "createdAt"> & {
  kind: string;
};

/** The current Notes about a thing with no owner. There are few, so each read takes them all. */
async function thingNotesOf(userId: string): Promise<ThingNote[]> {
  const rows = await db()
    .select({
      noteId: notes.noteId,
      title: notes.title,
      names: notes.names,
      thingKeys: notes.thingKeys,
      createdAt: notes.createdAt,
      kind: notes.thingKind,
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
    ref: refOf(source, note.kind, identity),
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

/** The words of a text, in lower case, with one space between them. */
const wordsOf = (text: SQL): SQL =>
  sql`btrim(regexp_replace(lower(normalize(${text}, NFKC)), '[^[:alnum:]]+', ' ', 'g'))`;

const MATCHES = ["similar", "part", "exact"] as const;

/** One name of a candidate. `candidate` is its place in the list of its store. */
interface CandidateName {
  candidate: number;
  group: string;
  name: string;
}

/** The best names of each group for the query, with the count of each group. */
async function rankNames(names: readonly CandidateName[], query: string) {
  const { rows } = await db().execute<{
    candidate: number;
    group: string;
    rank: number;
    total: number;
  }>(sql`
    with said as (
      select one.candidate, one."group", ${wordsOf(sql`one.name`)} as words, ${wordsOf(sql`${query}::text`)} as asked
        from jsonb_to_recordset(${JSON.stringify(names)}::jsonb) as one(candidate int, "group" text, name text)
    ), ranked as (
      select candidate, "group",
             max(case
               when position(' ' || words || ' ' in ' ' || asked || ' ') > 0 then 2
               when position(' ' || asked || ' ' in ' ' || words || ' ') > 0 then 1
               when strict_word_similarity(words, asked) >= ${NEAR_SPELLING} then 0
             end) as rank,
             max(strict_word_similarity(words, asked)) as near
        from said
       where words <> '' and asked <> ''
       group by candidate, "group"
    ), placed as (
      select candidate, "group", rank,
             (row_number() over (partition by "group" order by rank desc, near desc, candidate))::int as place,
             (count(*) over (partition by "group"))::int as total
        from ranked
       where rank is not null
    )
    select candidate, "group", rank, total from placed
     where place <= ${MATCHES_PER_KIND}
     order by rank desc, place, "group"
  `);

  return rows;
}

/**
 * Each candidate of each kind that the query can name, the best match first. Code finds them, and
 * the model decides which one fits. A row matches on its own name only. Thus the name of a repository
 * gives the repository, not each pull request in it.
 */
export async function matchThings(userId: string, query: string): Promise<ThingMatches> {
  const [objects, repositories, thingNotes] = await Promise.all([
    db()
      .select(objectFields)
      .from(integrationObjects)
      .where(and(objectsOf(userId), isNotNull(objectName)))
      .orderBy(...newestFirst),
    repositoriesOf(userId).orderBy(sql`happened_at desc nulls last`),
    thingNotesOf(userId),
  ]);

  const candidates = [
    ...repositories.map(({ fullName, happenedAt }) => ({
      thing: () => repositoryThing(fullName, happenedAt),
      ...REPOSITORY,
      names: [fullName, fullName.split("/").at(-1) ?? fullName],
    })),
    ...thingNotes.map((note) => {
      const thing = noteThing(note);

      return {
        thing: () => thing,
        source: thing.source,
        kind: thing.kind,
        names: [
          note.title,
          ...note.names,
          ...note.thingKeys.map((key) => noteIdentity(key).identity),
        ],
      };
    }),
    ...objects.map((row) => ({
      thing: () => objectThing(row),
      source: row.source,
      kind: row.kind,
      names: row.name === null ? [] : [row.name],
    })),
  ];

  const ranked = await rankNames(
    candidates.flatMap(({ source, kind, names }, candidate) =>
      names.map((name) => ({ candidate, group: `${source}:${kind}`, name })),
    ),
    query,
  );

  const totals = new Map<string, ThingMatches["cut"][number]>();

  const items = ranked.flatMap(({ candidate, group, rank, total }) => {
    const found = candidates[candidate];
    const match = MATCHES[rank];

    if (!found || !match) return [];

    if (total > MATCHES_PER_KIND) {
      totals.set(group, { source: found.source, kind: found.kind, total });
    }

    return [{ match, thing: found.thing() }];
  });

  return { items, cut: [...totals.values()] };
}

// ---------------------------------------------------------------------------
// kinds
// ---------------------------------------------------------------------------

/** One line for each source and kind that has a stored thing. */
export async function thingKinds(userId: string): Promise<ThingKindLine[]> {
  const [objects, repositories, thingNotes] = await Promise.all([
    db()
      .select({
        source: objectSource.as("source"),
        kind: integrationObjects.kind,
        count: sql<number>`count(*)::int`,
        named: sql<number>`count(${objectName})::int`,
        newest: newestFact,
      })
      .from(integrationObjects)
      .where(objectsOf(userId))
      .groupBy(sql`1`, integrationObjects.kind)
      .orderBy(sql`1`, integrationObjects.kind),
    repositoriesOf(userId).orderBy(sql`happened_at desc nulls last`),
    thingNotesOf(userId),
  ]);

  const lines: ThingKindLine[] = objects.map(({ newest, ...line }) => ({
    ...line,
    newestFactAt: newest?.toISOString() ?? null,
  }));

  if (repositories.length > 0) {
    lines.push({
      ...REPOSITORY,
      count: repositories.length,
      named: repositories.length,
      newestFactAt: repositories[0]?.happenedAt?.toISOString() ?? null,
    });
  }

  // The newest Note comes first, so the first one of a kind gives its time.
  const noteLines = new Map<string, ThingKindLine>();

  for (const { source, kind, happenedAt } of thingNotes.map(noteThing)) {
    const line = noteLines.get(`${source}:${kind}`);

    if (line) {
      line.count += 1;
      line.named += 1;
    } else {
      noteLines.set(`${source}:${kind}`, {
        source,
        kind,
        count: 1,
        named: 1,
        newestFactAt: happenedAt,
      });
    }
  }

  return [...lines, ...noteLines.values()];
}

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

/** The things that pass each filter, the newest first. `total` counts the ones that the limit cuts. */
export async function listThings(
  userId: string,
  { source, kind, state, repository, limit }: ListThingsInput,
): Promise<ThingList> {
  const where = and(
    objectsOf(userId),
    source ? sql`${objectSource} = ${source}` : undefined,
    kind ? eq(integrationObjects.kind, kind) : undefined,
    state ? eq(integrationObjects.stateCategory, state) : undefined,
    repository ? sql`lower(${integrationObjects.repo}) = ${repository.toLowerCase()}` : undefined,
  );

  // A repository and a Note thing have no state, and neither one is in a repository.
  const stateless = state === undefined && repository === undefined;

  const [objects, counted, repositories, thingNotes] = await Promise.all([
    db()
      .select(objectFields)
      .from(integrationObjects)
      .where(where)
      .orderBy(...newestFirst)
      .limit(limit),
    db()
      .select({ count: sql<number>`count(*)::int` })
      .from(integrationObjects)
      .where(where),
    stateless ? repositoriesOf(userId) : [],
    stateless ? thingNotesOf(userId) : [],
  ]);

  const others = [
    ...repositories.map(({ fullName, happenedAt }) => repositoryThing(fullName, happenedAt)),
    ...thingNotes.map(noteThing),
  ].filter(
    (thing) =>
      (source === undefined || thing.source === source) &&
      (kind === undefined || thing.kind === kind),
  );

  const newest = ({ happenedAt }: ThingOutput): number =>
    happenedAt === null ? 0 : Date.parse(happenedAt);

  return {
    items: [...objects.map(objectThing), ...others]
      .toSorted((a, b) => newest(b) - newest(a))
      .slice(0, limit),
    total: (counted[0]?.count ?? 0) + others.length,
  };
}

// ---------------------------------------------------------------------------
// get
// ---------------------------------------------------------------------------

/** The most refs that an ambiguous key gives. */
const AMBIGUOUS_REFS = 10;

interface ParsedRef {
  source?: string;
  kind?: string;
  identity: string;
}

/** `source:kind:identity`, or a key with no source and no kind. */
function parseRef(ref: string): ParsedRef {
  // The kind of an open thing can be `other: landlord`, so it can hold one more colon.
  const parts = /^([^:/\s]+):((?:other: )?[^:/]+):(.+)$/s.exec(ref);

  if (!parts?.[1] || !parts[2] || !parts[3]) return { identity: ref };

  return { source: parts[1], kind: parts[2], identity: parts[3] };
}

/** The stored forms that an identity can have: as written, as a URL, and as a pull request. */
function keyForms(identity: string): string[] {
  const [, repoFullName, number] = /^([^#\s]+\/[^#\s]+)#(\d+)$/.exec(identity) ?? [];

  const pull =
    repoFullName && number
      ? canonicalizeGithubPullRequestUrl({ repoFullName, number: Number(number) })
      : null;

  const url = thingKey({ url: /^https?:\/\//i.test(identity) ? identity : `https://${identity}` });

  return [identity, url?.key, pull].flatMap((form) => (form ? [form.toLowerCase()] : []));
}

/** The `owner/repo` that an identity names, as a name or as a GitHub URL. */
const repositoryName = (identity: string): string | null =>
  canonicalizeGithubRepoFullName(
    identity.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, "").replace(/\/+$/, ""),
  );

/** One thing by its ref, or by any of its keys. Two things can share a key, such as a sha. */
export async function getThing(userId: string, ref: string): Promise<GetThingResult> {
  const { source, kind, identity } = parseRef(ref);

  const isAsked = (thing: { source: string; kind: string }): boolean =>
    (source === undefined || source === thing.source) &&
    (kind === undefined || kind === thing.kind);

  const forms = sql`(${sql.join(
    keyForms(identity).map((form) => sql`${form}`),
    sql`, `,
  )})`;

  const [objects, thingNotes] = await Promise.all([
    db()
      .select(objectFields)
      .from(integrationObjects)
      .where(
        and(
          objectsOf(userId),
          source ? sql`${objectSource} = ${source}` : undefined,
          kind ? eq(integrationObjects.kind, kind) : undefined,
          sql`(lower(${integrationObjects.key}) in ${forms} or lower(${integrationObjects.externalId}) in ${forms} or exists (
            select 1 from ${integrationObjectKeys}
             where ${integrationObjectKeys.objectId} = ${integrationObjects.id}
               and lower(${integrationObjectKeys.keyValue}) in ${forms}
          ))`,
        ),
      )
      .orderBy(...newestFirst)
      .limit(AMBIGUOUS_REFS),
    thingNotesOf(userId),
  ]);

  const foundNotes = thingNotes.filter((note) =>
    note.thingKeys.some((key) => {
      const own = noteIdentity(key);

      return (
        isAsked({ source: own.source, kind: note.kind }) &&
        own.identity.toLowerCase() === identity.toLowerCase()
      );
    }),
  );

  const fullName = isAsked(REPOSITORY) ? repositoryName(identity) : null;
  const holds = fullName === null ? [] : await repositoryHolds(userId, fullName);

  const refs = [
    ...objects.map((row) => objectThing(row).ref),
    ...foundNotes.map((note) => noteThing(note).ref),
    ...(holds.length > 0 && fullName ? [refOf(REPOSITORY.source, REPOSITORY.kind, fullName)] : []),
  ];

  if (refs.length > 1) return { status: "ambiguous", refs };

  const [row] = objects;

  if (row) {
    const keys = await db()
      .select({ value: integrationObjectKeys.keyValue })
      .from(integrationObjectKeys)
      .where(eq(integrationObjectKeys.objectId, row.id))
      .orderBy(integrationObjectKeys.keyValue);

    return {
      status: "found",
      thing: objectThing(row),
      keys: [...new Set([row.key ?? "", ...keys.map(({ value }) => value)])],
    };
  }

  const [note] = foundNotes;

  if (note) {
    return {
      status: "found",
      thing: noteThing(note),
      keys: note.thingKeys.map((key) => noteIdentity(key).identity),
    };
  }

  if (fullName === null || holds.length === 0) return { status: "not_found" };

  const newest = holds.map(({ newestAt }) => newestAt).filter((at) => at !== null);

  return {
    status: "found",
    thing: repositoryThing(
      fullName,
      newest.length ? new Date(Math.max(...newest.map((at) => at.getTime()))) : null,
    ),
    keys: [`https://github.com/${fullName}`, fullName],
    holds: holds.map(({ newestAt: _newestAt, state, ...line }) => ({
      ...line,
      state: categoryOf(state),
    })),
  };
}

const repositoryHolds = (userId: string, fullName: string) =>
  db()
    .select({
      source: objectSource.as("source"),
      kind: integrationObjects.kind,
      state: integrationObjects.stateCategory,
      count: sql<number>`count(*)::int`,
      newestAt: newestFact,
    })
    .from(integrationObjects)
    .where(and(objectsOf(userId), sql`lower(${integrationObjects.repo}) = ${fullName}`))
    .groupBy(sql`1`, integrationObjects.kind, integrationObjects.stateCategory)
    .orderBy(sql`1`, integrationObjects.kind, integrationObjects.stateCategory);
