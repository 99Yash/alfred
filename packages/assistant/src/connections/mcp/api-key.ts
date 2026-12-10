/**
 * API-key storage for an MCP connection, sent in a header or query parameter.
 * The key is stored sealed and opened once per request in `withApiKey`. Nothing caches it.
 */

import { mcpApiKeyPlacementSchema, redacted, type McpApiKeyPlacement } from "@alfred/contracts";
import { db } from "@alfred/db";
import { credentialBinding, credentialVault } from "@alfred/db/credential-vault";
import { createId } from "@alfred/db/helpers";
import { mcpApiKeyCredentials, mcpConnections } from "@alfred/db/schemas";
import { and, eq } from "drizzle-orm";
import { HostedEndpointError } from "../hosted-endpoint";
import type { McpApiKeyCredentialReader } from "./endpoint-authorization";

export interface PersistMcpApiKeyCredentialInput {
  connectionId: string;
  userId: string;
  placement: McpApiKeyPlacement;
  /** Plaintext; sealed before storage. */
  value: string;
}

/** The API-key reader for an owned connection, or `undefined` when it has no key. */
export async function readApiKeyAuthForConnection(
  connectionId: string,
  userId: string,
): Promise<McpApiKeyCredentialReader | undefined> {
  const [row] = await db()
    .select({
      id: mcpApiKeyCredentials.id,
      userId: mcpApiKeyCredentials.userId,
      placement: mcpApiKeyCredentials.placement,
      secret: mcpApiKeyCredentials.secret,
    })
    .from(mcpConnections)
    .innerJoin(
      mcpApiKeyCredentials,
      and(
        eq(mcpApiKeyCredentials.id, mcpConnections.apiKeyCredentialId),
        eq(mcpApiKeyCredentials.connectionId, mcpConnections.id),
        eq(mcpApiKeyCredentials.userId, mcpConnections.userId),
      ),
    )
    .where(and(eq(mcpConnections.id, connectionId), eq(mcpConnections.userId, userId)))
    .limit(1);

  if (!row) return undefined;

  return {
    placement: async () => {
      const parsed = mcpApiKeyPlacementSchema.safeParse(row.placement);

      if (!parsed.success) {
        // An old row from before the name rule tightened. Throw a typed 4xx, not a 500.
        throw new HostedEndpointError(
          "invalid_placement",
          "The stored API-key placement is invalid. Remove and re-add the key.",
        );
      }

      return parsed.data;
    },
    secret: async () =>
      redacted(
        credentialVault().open(row.secret, credentialBinding(mcpApiKeyCredentials.secret, row)),
      ),
  };
}

/**
 * Seal and bind an API key in one transaction; a re-add replaces it in place.
 * Clears `credentialId`: a CHECK allows one credential pointer. The OAuth store clears the inverse.
 * The key is sealed to its row (#1872). The id is made here for an insert. A re-add keeps the
 * old row id, so the key is sealed to that id and written in the same transaction.
 */
export async function persistApiKeyCredential(
  input: PersistMcpApiKeyCredentialInput,
): Promise<void> {
  const id = createId("mcpk");

  const sealTo = (rowId: string) =>
    credentialVault().seal(
      input.value,
      credentialBinding(mcpApiKeyCredentials.secret, { id: rowId, userId: input.userId }),
    );

  await db().transaction(async (tx) => {
    const [owned] = await tx
      .select({ id: mcpConnections.id })
      .from(mcpConnections)
      .where(
        and(eq(mcpConnections.id, input.connectionId), eq(mcpConnections.userId, input.userId)),
      )
      .limit(1);

    if (!owned) throw new Error("MCP API-key connection does not belong to this user");

    const [credential] = await tx
      .insert(mcpApiKeyCredentials)
      .values({
        id,
        userId: input.userId,
        connectionId: input.connectionId,
        placement: input.placement,
        secret: sealTo(id),
      })
      .onConflictDoUpdate({
        target: mcpApiKeyCredentials.connectionId,
        // No secret here: it is sealed to the row id, which the conflict decides.
        set: {
          placement: input.placement,
          updatedAt: new Date(),
        },
      })
      .returning();

    if (!credential) throw new Error("MCP API-key upsert returned no row");

    if (credential.id !== id) {
      await tx
        .update(mcpApiKeyCredentials)
        .set({ secret: sealTo(credential.id) })
        .where(eq(mcpApiKeyCredentials.id, credential.id));
    }

    await tx
      .update(mcpConnections)
      .set({ apiKeyCredentialId: credential.id, credentialId: null, updatedAt: new Date() })
      .where(
        and(eq(mcpConnections.id, input.connectionId), eq(mcpConnections.userId, input.userId)),
      );
  });
}
