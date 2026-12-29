import {
  assertNever,
  credentialAccountLabel,
  sourceIdentitySchema,
  type ClaimEvidence,
} from "@alfred/contracts";
import type { DbTransaction } from "@alfred/db";
import { chatMessages, documents, integrationCredentials, observations } from "@alfred/db/schemas";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { valueSignature } from "./signature";

/**
 * What code checks about the sources of a Note before a write (docs/theory/memory.md section 3.3
 * rule 1, section 4.1). The model judges whether a source supports the statement.
 */

/** An item that a Note statement can cite. The quote of a chat citation is not a part of it. */
type CitableItem = Extract<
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

/**
 * Check that a cited item exists, belongs to the user, is not newer than the Note version, and has
 * an author that a Note can cite.
 */
export async function resolveCitedSource(
  tx: DbTransaction,
  { userId, writtenAt, item }: { userId: string; writtenAt: Date; item: CitableItem },
): Promise<CitedSource> {
  const check = (at: Date | undefined, userWords: string | null = null): CitedSource => {
    if (!at) return { ok: false, reason: "source_missing" };

    if (at > writtenAt) return { ok: false, reason: "source_newer_than_note" };

    return { ok: true, userWords };
  };

  switch (item.kind) {
    // The edit has no row of its own. The claim that carries it is the record of it.
    case "user_edit":
      return check(new Date(item.at));
    case "chat_message": {
      const [row] = await tx
        .select({
          role: chatMessages.role,
          content: chatMessages.content,
          createdAt: chatMessages.createdAt,
        })
        .from(chatMessages)
        .where(and(eq(chatMessages.id, item.id), eq(chatMessages.userId, userId)));

      if (row && row.role !== "user") return { ok: false, reason: "source_not_user_message" };

      return check(row?.createdAt, row?.content);
    }

    case "document": {
      const [row] = await tx
        .select({ createdAt: documents.createdAt })
        .from(documents)
        .where(and(eq(documents.id, item.id), eq(documents.userId, userId)));

      return check(row?.createdAt);
    }

    case "observation": {
      const [row] = await tx
        .select({ payload: observations.payload, createdAt: observations.createdAt })
        .from(observations)
        .where(and(eq(observations.id, item.id), eq(observations.userId, userId)));

      if (row && !statedBySourceSchema.safeParse(row.payload).success) {
        return { ok: false, reason: "source_author_unknown" };
      }

      return check(row?.createdAt);
    }

    default:
      return assertNever(item, "cited item");
  }
}

/**
 * The account names that the connected integrations of the user hold, as value signatures. A value
 * with one of these signatures has a source as its owner, so a Note does not copy it. A disconnect
 * deletes the row, so each row is a connected account.
 */
export async function readSourceOwnedSignatures(
  tx: DbTransaction,
  userId: string,
): Promise<ReadonlySet<string>> {
  const rows = await tx
    .select({ accountLabel: integrationCredentials.accountLabel })
    .from(integrationCredentials)
    .where(eq(integrationCredentials.userId, userId));

  return new Set(
    rows.flatMap((row) => {
      const label = credentialAccountLabel(row);

      return label ? [valueSignature(label)] : [];
    }),
  );
}
