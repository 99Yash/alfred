import {
  canonicalizeGithubPullRequestUrl,
  getObjectDef,
  integrationEntry,
  type ThingKeyOutput,
} from "@alfred/contracts";
import { declaredRegistrableDomain, thingKey } from "@alfred/contracts/thing-key";
import { db } from "@alfred/db";
import {
  integrationObjectKeys,
  integrationObjects,
  type IntegrationObject,
} from "@alfred/db/schemas";
import { and, desc, eq, inArray, isNotNull, or, sql, type SQL } from "drizzle-orm";

/**
 * The rows that a key names, for a reader that does not know the kind of the key
 * (`alfred.things.get`). `lookupByKey` of the store is for a reader that knows it.
 */

/** The domain of a GitHub key with no URL. */
const GITHUB_DOMAIN = declaredRegistrableDomain(integrationEntry("github").domain);

/**
 * The stored spellings of a key: as written, as a URL, and in the scope of a repository. Only the
 * parts that the source does not read by case fold: a branch and a project id keep their case.
 */
export function objectKeyForms(written: string): string[] {
  const text = written.trim();
  const url = thingKey({ url: /^https?:\/\//i.test(text) ? text : `https://${text}` });
  const [, repository, id] = /^([^#\s]+\/[^#\s]+)#(.+)$/s.exec(text) ?? [];

  const scoped =
    repository && id ? thingKey({ domain: GITHUB_DOMAIN, scope: { repository }, id: [id] }) : null;

  const pull =
    repository && id && /^\d+$/.test(id)
      ? canonicalizeGithubPullRequestUrl({ repoFullName: repository, number: Number(id) })
      : null;

  return [...new Set([text, url?.key, scoped?.key, pull].filter((form) => form != null))];
}

/**
 * The head commit of a pull request. Two pull requests can have one head, and the key table keeps
 * only the last one of them, so the row itself answers. A CI row also has the attribute, but the
 * commit is not its key (`github-reducer.ts`).
 */
const headShaOfPull: SQL<string | null> =
  sql`case when ${integrationObjects.kind} = 'pull_request' then ${integrationObjects.attributes} ->> 'head_sha' end`;

/** The shortest sha that names a commit. Git and GitHub print seven characters. */
const SHORT_SHA_LENGTH = getObjectDef("github").prefixableKeys.head_sha ?? 40;

const isSha = (word: string): boolean =>
  word.length >= SHORT_SHA_LENGTH && /^(?=.*\d)(?=.*[a-f])[0-9a-f]{1,40}$/i.test(word);

/**
 * What the rows cannot prove about a key. The store keeps the head commits of a pull request only, and
 * one pull request for an old head. GitHub has the full answer, so the reader asks it at run time.
 */
export function objectKeyGaps(written: string): string[] {
  return isSha(written.trim())
    ? [
        "Alfred does not store each pull request of a commit. Search the pull requests at GitHub for this sha before you say which ones have it.",
      ]
    : [];
}

/** The columns that state one thing. */
export const objectColumns = {
  id: integrationObjects.id,
  domain: integrationObjects.domain,
  key: integrationObjects.key,
  source: integrationObjects.source,
  kind: integrationObjects.kind,
  title: integrationObjects.title,
  stateCategory: integrationObjects.stateCategory,
  nativeState: integrationObjects.nativeState,
  repo: integrationObjects.repo,
  url: integrationObjects.url,
  stateDeliveredAt: integrationObjects.stateDeliveredAt,
};

export type ObjectRow = Pick<IntegrationObject, keyof typeof objectColumns>;

/** The rows of the user that are things. An MCP health row has no key (ADR-0141 decision 11). */
export const keyedObjectsOf = (userId: string): SQL | undefined =>
  and(eq(integrationObjects.userId, userId), isNotNull(integrationObjects.key));

/** A row with no time comes last. Postgres puts it first in a plain `desc`. */
export const newestObjectFirst = [
  sql`${integrationObjects.stateDeliveredAt} desc nulls last`,
  sql`${integrationObjects.id} collate "C" desc`,
];

/** The ids of the rows that have such a key in the key table. */
const aliasOwners = (userId: string, condition: SQL) =>
  db()
    .select({ id: integrationObjectKeys.objectId })
    .from(integrationObjectKeys)
    .where(and(eq(integrationObjectKeys.userId, userId), condition));

/** A row that has one of the forms as a key, also a key that things can share. */
const hasAnyKey = (userId: string, forms: string[]): SQL | undefined =>
  or(
    inArray(integrationObjects.key, forms),
    inArray(integrationObjects.externalId, forms),
    inArray(headShaOfPull, forms),
    inArray(
      integrationObjects.id,
      aliasOwners(userId, inArray(integrationObjectKeys.keyValue, forms)),
    ),
  );

/**
 * The rows that `forms` names, the newest first, with the count of all of them. `thing_key` reads
 * only the key of the row, which names one thing. `any` also reads the keys that things can share.
 */
export async function findObjectsByKey(
  userId: string,
  forms: readonly string[],
  { by, where, limit }: { by: "thing_key" | "any"; where?: SQL | undefined; limit: number },
): Promise<{ rows: ObjectRow[]; total: number }> {
  const values = [...forms];

  const named =
    by === "thing_key" ? inArray(integrationObjects.key, values) : hasAnyKey(userId, values);

  const found = await db()
    .select({ ...objectColumns, total: sql<number>`(count(*) over ())::int` })
    .from(integrationObjects)
    .where(and(keyedObjectsOf(userId), where, named))
    .orderBy(...newestObjectFirst)
    .limit(limit);

  return { rows: found.map(({ total: _total, ...row }) => row), total: found[0]?.total ?? 0 };
}

/**
 * The rows that one word of a sentence refers to: by a key, a URL, a short sha, or a branch. It is
 * exact, so a word that names nothing gives no row. The caller sends only a word with a digit or a
 * separator: a plain word such as `main` is a branch in each repository.
 */
export async function findObjectsByReference(userId: string, word: string): Promise<ObjectRow[]> {
  const forms = objectKeyForms(word);
  const startsWithSha = `${word.toLowerCase()}%`;

  return db()
    .select(objectColumns)
    .from(integrationObjects)
    .where(
      and(
        keyedObjectsOf(userId),
        or(
          hasAnyKey(userId, forms),
          inArray(integrationObjects.url, forms),
          // A target has its branch in its key, after the scope. An attempt does not, so a branch
          // gives the current state and not the history.
          sql`${word} = any((string_to_array(${integrationObjects.key}, '#'))[2:])`,
          sql`${integrationObjects.attributes} ->> 'head_ref' = ${word}`,
          isSha(word)
            ? or(
                sql`${headShaOfPull} like ${startsWithSha}`,
                inArray(
                  integrationObjects.id,
                  aliasOwners(userId, sql`${integrationObjectKeys.keyValue} like ${startsWithSha}`),
                ),
              )
            : undefined,
        ),
      ),
    )
    .orderBy(...newestObjectFirst);
}

/** The rows with one of these numbers, such as the 12 of `#12`. The caller checks the words around it. */
export async function findObjectsByNumber(
  userId: string,
  numbers: readonly string[],
): Promise<Array<ObjectRow & { number: string }>> {
  if (numbers.length === 0) return [];

  const number = sql<string>`${integrationObjects.attributes} ->> 'number'`;

  return db()
    .select({ ...objectColumns, number })
    .from(integrationObjects)
    .where(and(keyedObjectsOf(userId), inArray(number, [...numbers])))
    .orderBy(...newestObjectFirst);
}

/** Each key that {@link findObjectsByKey} accepts for these rows, by row id. The thing key is first. */
export async function keysOfObjects(
  userId: string,
  ids: readonly string[],
): Promise<Map<string, ThingKeyOutput[]>> {
  if (ids.length === 0) return new Map();

  const [rows, aliases] = await Promise.all([
    db()
      .select({
        id: integrationObjects.id,
        domain: integrationObjects.domain,
        key: integrationObjects.key,
        externalId: integrationObjects.externalId,
        headSha: headShaOfPull,
      })
      .from(integrationObjects)
      .where(and(keyedObjectsOf(userId), inArray(integrationObjects.id, [...ids]))),
    db()
      .select({ id: integrationObjectKeys.objectId, key: integrationObjectKeys.keyValue })
      .from(integrationObjectKeys)
      .where(
        and(
          eq(integrationObjectKeys.userId, userId),
          inArray(integrationObjectKeys.objectId, [...ids]),
        ),
      )
      .orderBy(desc(integrationObjectKeys.updatedAt), integrationObjectKeys.keyValue),
  ]);

  return new Map(
    rows.map(({ id, domain, key, externalId, headSha }) => [
      id,
      [
        ...new Set([
          key,
          externalId,
          headSha,
          ...aliases.filter((alias) => alias.id === id).map((alias) => alias.key),
        ]),
      ].flatMap((value) => (value === null ? [] : [{ domain, key: value }])),
    ]),
  );
}
