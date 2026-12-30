import {
  assertNever,
  credentialAccountLabel,
  isFactKey,
  sourceIdentitySchema,
  type ClaimEvidence,
} from "@alfred/contracts";
import type { DbTransaction } from "@alfred/db";
import { chatMessages, documents, integrationCredentials, observations } from "@alfred/db/schemas";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { valueSignature } from "./signature";

/**
 * What code checks about the sources of a Note before a write (docs/theory/memory.md section 3.3
 * rule 1, section 4.1). The model judges whether a source supports the statement.
 */

/** An item that a Note statement can cite. The quote of a chat citation is not a part of it. */
export type CitableItem = Extract<
  ClaimEvidence,
  { kind: "chat_message" | "user_edit" | "document" | "observation" }
>;

export type CitedSourceProblem =
  /** No row has the id, or the row belongs to a different user. */
  | "source_missing"
  | "source_newer_than_note"
  | "source_not_user_message"
  /** The row does not say who states it, so it can be Alfred's own output. */
  | "source_author_unknown";

export type CitedSource =
  /** `userWords` is the text of a chat message, for the quote. */
  { ok: true; userWords: string | null } | { ok: false; reason: CitedSourceProblem };

/**
 * An observation that a source states names that source in its payload. Alfred's own reading of a
 * mail (`triage/object-links.ts`) names none.
 */
const statedBySourceSchema = z.object({ source: sourceIdentitySchema });

/** The ids of one kind of item, each one time. */
const idsOf = (items: readonly CitableItem[], kind: Exclude<CitableItem["kind"], "user_edit">) => [
  ...new Set(items.flatMap((item) => (item.kind === kind ? [item.id] : []))),
];

/**
 * Check that each cited item exists, belongs to the user, is not newer than the Note version, and
 * has an author that a Note can cite. It reads all the items with one query for each kind. The
 * result answers for the items of `items` only: a different item reads as `source_missing`.
 */
export async function resolveCitedSources(
  tx: DbTransaction,
  { userId, writtenAt, items }: { userId: string; writtenAt: Date; items: readonly CitableItem[] },
): Promise<(item: CitableItem) => CitedSource> {
  const chatIds = idsOf(items, "chat_message");
  const documentIds = idsOf(items, "document");
  const observationIds = idsOf(items, "observation");

  const messages = chatIds.length
    ? await tx
        .select({
          id: chatMessages.id,
          role: chatMessages.role,
          content: chatMessages.content,
          createdAt: chatMessages.createdAt,
        })
        .from(chatMessages)
        .where(and(eq(chatMessages.userId, userId), inArray(chatMessages.id, chatIds)))
    : [];

  const documentRows = documentIds.length
    ? await tx
        .select({ id: documents.id, createdAt: documents.createdAt })
        .from(documents)
        .where(and(eq(documents.userId, userId), inArray(documents.id, documentIds)))
    : [];

  const observationRows = observationIds.length
    ? await tx
        .select({
          id: observations.id,
          payload: observations.payload,
          createdAt: observations.createdAt,
        })
        .from(observations)
        .where(and(eq(observations.userId, userId), inArray(observations.id, observationIds)))
    : [];

  const messageOf = new Map(messages.map((row) => [row.id, row]));
  const documentOf = new Map(documentRows.map((row) => [row.id, row]));
  const observationOf = new Map(observationRows.map((row) => [row.id, row]));

  const check = (at: Date | undefined, userWords: string | null = null): CitedSource => {
    if (!at) return { ok: false, reason: "source_missing" };

    if (at > writtenAt) return { ok: false, reason: "source_newer_than_note" };

    return { ok: true, userWords };
  };

  return (item) => {
    switch (item.kind) {
      // The edit has no row of its own. The claim that carries it is the record of it.
      case "user_edit":
        return check(new Date(item.at));
      case "chat_message": {
        const row = messageOf.get(item.id);

        if (row && row.role !== "user") return { ok: false, reason: "source_not_user_message" };

        return check(row?.createdAt, row?.content);
      }

      case "document":
        return check(documentOf.get(item.id)?.createdAt);
      case "observation": {
        const row = observationOf.get(item.id);

        if (row && !statedBySourceSchema.safeParse(row.payload).success) {
          return { ok: false, reason: "source_author_unknown" };
        }

        return check(row?.createdAt);
      }

      default:
        return assertNever(item, "cited item");
    }
  };
}

/** How the value of a claim about the user relates to the connected accounts of the user. */
export type AccountRelation =
  /** The key names the account, and the value is its label. The integration owns the value. */
  | "owned"
  /** Only the text is the same. It proves no owner, so the claim moves and a person can look. */
  | "same_text"
  | "none";

/**
 * Read the connected accounts of the user, and tell how a claim relates to them. A canonical fact
 * key starts with the provider when it names an account of that provider: `github_username`. An
 * employer with the text of a GitHub login is not that login. A disconnect deletes the row, so
 * each row is a connected account.
 */
export async function readAccountRelations(
  tx: DbTransaction,
  userId: string,
): Promise<(key: string, value: string) => AccountRelation> {
  const rows = await tx
    .select({
      provider: integrationCredentials.provider,
      accountLabel: integrationCredentials.accountLabel,
    })
    .from(integrationCredentials)
    .where(eq(integrationCredentials.userId, userId));

  const accounts = rows.flatMap((row) => {
    const label = credentialAccountLabel(row);

    return label ? [{ provider: row.provider, signature: valueSignature(label) }] : [];
  });

  return (key, value) => {
    const signature = valueSignature(value);
    const same = accounts.filter((account) => account.signature === signature);

    if (isFactKey(key) && same.some(({ provider }) => key.startsWith(`${provider}_`))) {
      return "owned";
    }

    return same.length > 0 ? "same_text" : "none";
  };
}
