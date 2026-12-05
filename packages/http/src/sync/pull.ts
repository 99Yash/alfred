import { db } from "@alfred/db";
import { replicacheClient, replicacheClientGroup } from "@alfred/db/schemas";
import {
  REPLICACHE_SCHEMA_VERSION,
  SYNC_MODEL,
  type IDBKeys,
  type SyncedEntity,
} from "@alfred/sync";
import { asc, eq, sql } from "drizzle-orm";
import { getCVRStore, type ClientViewMap, type CVRRow, type CVRSnapshot } from "./cvr";
import { SYNC_ENTITIES } from "./read";
import { ReplicacheModel } from "./model";

type PatchOp =
  | { op: "put"; key: string; value: SyncedEntity }
  | { op: "del"; key: string }
  | { op: "clear" };

export interface PullResponse {
  cookie: ReplicacheModel.PullCookie;
  lastMutationIDChanges: Record<string, number>;
  patch: PatchOp[];
}

/**
 * Any bad cookie shape is `null`, a cold sync. `order` is capped below the Postgres
 * integer max, because pull adds 1 before it stores the cookie.
 */
function narrowPullCookie(raw: unknown): ReplicacheModel.PullCookie | null {
  const parsed = ReplicacheModel.pullCookieSchema.safeParse(raw);

  return parsed.success ? parsed.data : null;
}

/**
 * Replicache's answer for a client whose schema is not the server's. The client then runs
 * `onUpdateNeeded`, which reloads the page by default, so an old tab gets the new code and a
 * new IndexedDB. Its pending mutations still reach push: each mutator parses its own arguments,
 * and a mutation in an old shape fails that parse and is skipped (the LMID still advances).
 */
export interface VersionNotSupportedResponse {
  error: "VersionNotSupported";
  versionType: "schema";
}

export async function handlePull(
  userId: string,
  body: ReplicacheModel.Pull,
): Promise<PullResponse | VersionNotSupportedResponse | { forbidden: true }> {
  // An old tab must not apply rows in the new shape: its parser drops them (ADR-0123 changed facts).
  // Replicache always sends `schemaVersion` (its default is ""); only a direct caller omits it.
  if (body.schemaVersion !== undefined && body.schemaVersion !== REPLICACHE_SCHEMA_VERSION) {
    return { error: "VersionNotSupported", versionType: "schema" };
  }

  const cookie = narrowPullCookie(body.cookie);
  const cvrStore = getCVRStore();

  return await db().transaction(async (tx) => {
    // Without the lock, two pulls can return the same cookie, which Replicache rejects.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${body.clientGroupID}))`);

    // Bind clientGroupID → userId on first pull; later pulls must match.
    const [existingGroup] = await tx
      .select()
      .from(replicacheClientGroup)
      .where(eq(replicacheClientGroup.id, body.clientGroupID));

    if (existingGroup) {
      if (existingGroup.userId !== userId) return { forbidden: true };
    } else {
      await tx
        .insert(replicacheClientGroup)
        .values({ id: body.clientGroupID, userId, cvrVersion: 0 })
        .onConflictDoNothing();
    }

    // A missing cookie, another client group, or an unreadable snapshot is a cold sync.
    const cookieMatchesGroup = cookie != null && cookie.clientGroupID === body.clientGroupID;

    const prev: CVRSnapshot | null = cookieMatchesGroup
      ? await cvrStore.get(body.clientGroupID, cookie.order)
      : null;

    const isColdSync = prev == null;
    const prevSnapshot: CVRSnapshot = prev ?? { entities: {} };

    // Read the LMIDs before the entity rows. Push does not take the lock above. It commits a
    // mutation's writes and its LMID together, and in READ COMMITTED each later statement sees
    // that commit. So each acknowledged mutation is in the patch. A mutation that commits after
    // this read can show in the patch with no acknowledgement: the client replays it on top, and
    // the next pull acknowledges it. With the old order, a push between the reads was
    // acknowledged with no patch, and its row was wrong until the next pull.
    const clients = await tx
      .select({ id: replicacheClient.id, lastMutationId: replicacheClient.lastMutationId })
      .from(replicacheClient)
      .where(eq(replicacheClient.clientGroupId, body.clientGroupID))
      .orderBy(asc(replicacheClient.id));

    const patch: PatchOp[] = [];

    if (isColdSync) patch.push({ op: "clear" });

    // `SYNC_ENTITIES` is tied to `SYNC_MODEL` at compile time, so no entity can skip pull.
    const nextEntities: Partial<Record<IDBKeys, ClientViewMap>> = {};

    for (const { slug, fetchRows } of SYNC_ENTITIES) {
      const prevMap = prevSnapshot.entities[slug] ?? {};
      const { unchanged, rows } = await fetchRows(tx, userId, prevMap);
      const nextMap: ClientViewMap = {};

      for (const version of unchanged) {
        nextMap[version.id] = { v: version.rowVersion };
      }

      for (const r of rows) {
        nextMap[r.id] = { v: r.rowVersion };
        const prevRow: CVRRow | undefined = prevMap[r.id];

        if (!prevRow || prevRow.v !== r.rowVersion) {
          patch.push({
            op: "put",
            key: r.storageKey,
            value: r.serialized,
          });
        }
      }

      if (!isColdSync) {
        for (const id of Object.keys(prevMap)) {
          if (!nextMap[id]) {
            patch.push({ op: "del", key: SYNC_MODEL[slug].storageKeyForCVRId(id) });
          }
        }
      }

      nextEntities[slug] = nextMap;
    }

    const currentLmids: Record<string, number> = {};

    for (const c of clients) currentLmids[c.id] = c.lastMutationId;
    const prevLmids = prevSnapshot.clients ?? {};
    const lastMutationIDChanges: Record<string, number> = {};

    for (const [cid, lmid] of Object.entries(currentLmids)) {
      if (prevLmids[cid] !== lmid) lastMutationIDChanges[cid] = lmid;
    }

    const nextSnapshot: CVRSnapshot = {
      entities: nextEntities,
      clients: currentLmids,
    };

    // The cookie order must never go back: Replicache then rejects the patch and re-pulls forever.
    // A forked client group starts at 0 but keeps the old cookie, so start from `cookie.order`,
    // even when the group does not match.
    const prevVersion = existingGroup?.cvrVersion ?? 0;
    const hasChanges = patch.length > 0 || Object.keys(lastMutationIDChanges).length > 0;
    const nextVersion = hasChanges ? Math.max(prevVersion, cookie?.order ?? 0) + 1 : prevVersion;

    if (nextVersion !== prevVersion) {
      await cvrStore.put(body.clientGroupID, nextVersion, nextSnapshot);
      await tx
        .update(replicacheClientGroup)
        .set({ cvrVersion: nextVersion })
        .where(eq(replicacheClientGroup.id, body.clientGroupID));
    }

    return {
      cookie: { order: nextVersion, clientGroupID: body.clientGroupID },
      lastMutationIDChanges,
      patch,
    };
  });
}
