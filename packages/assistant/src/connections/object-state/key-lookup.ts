import {
  canonicalizeGithubPullRequestUrl,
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

/**
 * What the rows cannot prove about a key. The store keeps the head commits of a pull request only, and
 * one pull request for an old head. GitHub has the full answer, so the reader asks it at run time.
 */
export function objectKeyGaps(written: string): string[] {
  return /^[0-9a-f]{40}$/i.test(written.trim())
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
    by === "thing_key"
      ? inArray(integrationObjects.key, values)
      : or(
          inArray(integrationObjects.key, values),
          inArray(integrationObjects.externalId, values),
          inArray(headShaOfPull, values),
          inArray(
            integrationObjects.id,
            db()
              .select({ id: integrationObjectKeys.objectId })
              .from(integrationObjectKeys)
              .where(
                and(
                  eq(integrationObjectKeys.userId, userId),
                  inArray(integrationObjectKeys.keyValue, values),
                ),
              ),
          ),
        );

  const found = await db()
    .select({ ...objectColumns, total: sql<number>`(count(*) over ())::int` })
    .from(integrationObjects)
    .where(and(keyedObjectsOf(userId), where, named))
    .orderBy(...newestObjectFirst)
    .limit(limit);

  return { rows: found.map(({ total: _total, ...row }) => row), total: found[0]?.total ?? 0 };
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
