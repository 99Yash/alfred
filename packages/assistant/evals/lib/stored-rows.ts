import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { GOOGLE_FEATURE_SCOPES, type TriageCategory } from "@alfred/contracts";
import { db } from "@alfred/db";
import {
  documents,
  emailTriage,
  ingestionState,
  integrationCredentials,
  integrationObjectKeys,
  integrationObjects,
  mcpConnections,
  mcpServers,
  user,
} from "@alfred/db/schemas";
import { RAILWAY_MCP_ENDPOINT_HREF } from "@alfred/assistant/connections/mcp";
import { evalStoredGmailMessage, type EvalStoredMail } from "./stored-mail";

/**
 * Seeders for the eval suites that replay redacted stored rows through the real store readers
 * (the `triage-deck` practice, at the database): one throwaway `user` row per case, everything
 * else cascading from it. The ids are deterministic per case, so a crashed run's rows are
 * deleted before the case seeds again. The rows are synthetic — `example.test` addresses, no
 * real names or bodies — because redaction is the privacy gate (ADR-0133), and a fixture that
 * carries a real body is a boundary fault.
 */

/** Every seeded row hangs off a user id with this prefix. */
const EVAL_USER_PREFIX = "eval-stored-rows-";

/**
 * One throwaway owner for a case. Deletes the case's stale user first, so a crashed run
 * cannot double its rows. Delete the row (not the rows it cascades to) when the case ends.
 */
export async function seedEvalUser(caseId: string): Promise<string> {
  const userId = `${EVAL_USER_PREFIX}${caseId}`;

  await db().delete(user).where(eq(user.id, userId));
  await db()
    .insert(user)
    .values({ id: userId, name: "Stored Rows Eval", email: `${userId}@example.test` });

  return userId;
}

/** Delete one case's user; every seeded row cascades. */
export async function deleteEvalUser(userId: string): Promise<void> {
  await db().delete(user).where(eq(user.id, userId));
}

/**
 * One triaged Gmail thread as the stores hold it: a `documents` row whose `raw` is a stored
 * Gmail message and an `email_triage` row pointing at it. `storedMail: false` seeds the triage
 * row without its mail — `email_triage.document_id` has no FK, by design, so a purged message
 * leaves the row — which is the reader's `unreadMail` sight. `earlier` stores older messages of
 * the same thread; the triage row points at the seeded mail, the latest one, as triage does.
 */
export async function seedTriageThread(
  userId: string,
  mail: Pick<EvalStoredMail, "from" | "subject" | "body" | "authoredAt"> & {
    /** `false` stores the triage row alone: the thread whose mail never arrived. */
    readonly storedMail?: boolean;
    /** The triage label. Defaults to `fyi`, the filler label the briefing never shows. */
    readonly category?: TriageCategory;
    /** Stored headers beyond From, Subject, and Date, such as a bulk header (`List-Unsubscribe`). */
    readonly headers?: Readonly<Record<string, string>>;
    /** Older messages of the thread, stored with the same thread id and no triage pointer. */
    readonly earlier?: readonly Pick<EvalStoredMail, "from" | "subject" | "body" | "authoredAt">[];
  },
): Promise<string> {
  const sourceId = `eval_${randomUUID()}`;

  for (const message of mail.earlier ?? []) {
    const messageId = `eval_${randomUUID()}`;

    await db()
      .insert(documents)
      .values({
        userId,
        source: "gmail",
        sourceId: messageId,
        sourceThreadId: sourceId,
        title: message.subject,
        content: message.body,
        contentHash: `${messageId}_hash`,
        raw: {
          ...evalStoredGmailMessage({
            id: messageId,
            from: message.from,
            subject: message.subject,
            body: message.body,
            authoredAt: message.authoredAt,
            labelIds: ["INBOX"],
          }),
          threadId: sourceId,
        },
        authoredAt: message.authoredAt,
        metadata: { from: message.from, snippet: message.body.slice(0, 160), labelIds: ["INBOX"] },
      });
  }

  let documentId: string;

  if (mail.storedMail === false) {
    documentId = `doc_unstored_${sourceId}`;
  } else {
    const [document] = await db()
      .insert(documents)
      .values({
        userId,
        source: "gmail",
        sourceId,
        sourceThreadId: sourceId,
        title: mail.subject,
        content: mail.body,
        contentHash: `${sourceId}_hash`,
        raw: evalStoredGmailMessage({
          id: sourceId,
          from: mail.from,
          subject: mail.subject,
          body: mail.body,
          authoredAt: mail.authoredAt,
          labelIds: ["INBOX"],
          headers: mail.headers,
        }),
        authoredAt: mail.authoredAt,
        metadata: { from: mail.from, snippet: mail.body.slice(0, 160), labelIds: ["INBOX"] },
      })
      .returning({ id: documents.id });

    if (!document) throw new Error("[stored-rows] the document row returned no id");

    documentId = document.id;
  }

  await db()
    .insert(emailTriage)
    .values({
      userId,
      sourceThreadId: sourceId,
      category: mail.category ?? "fyi",
      confidence: 0.9,
      model: "eval-stored-rows",
      documentId,
      classifiedAt: mail.authoredAt,
    });

  return documentId;
}

/** A connected GitHub App credential: durable connection truth for a live provider. */
export async function seedGithubCredential(userId: string): Promise<void> {
  await db()
    .insert(integrationCredentials)
    .values({
      userId,
      provider: "github",
      accountId: `eval_${randomUUID()}`,
      accountLabel: "yash@example.test",
      // Unsealed on purpose: the footprint reader never opens the token.
      accessToken: sql`'eval-token'`,
      installationId: `inst_${randomUUID()}`,
      scopes: [],
      status: "active",
    });
}

/** A ready MCP connection to Railway's built-in endpoint: connection truth for a planned provider. */
export async function seedRailwayMcpConnection(userId: string): Promise<void> {
  const endpoint = new URL(RAILWAY_MCP_ENDPOINT_HREF);

  const [server] = await db()
    .insert(mcpServers)
    .values({
      userId,
      canonicalResource: RAILWAY_MCP_ENDPOINT_HREF,
      endpointUrl: RAILWAY_MCP_ENDPOINT_HREF,
      endpointOrigin: endpoint.origin,
    })
    .returning({ id: mcpServers.id });

  if (!server) throw new Error("[stored-rows] the mcp server row returned no id");

  await db().insert(mcpConnections).values({
    userId,
    serverId: server.id,
    instanceKey: "default",
    label: "Railway",
    status: "ready",
  });
}

/**
 * One owned object, optionally with a typed key. `provider` is the row's own typed provider
 * value, which the admission rule may match by itself or pass over for the identity value.
 */ export async function seedObjectRow(
  userId: string,
  args: {
    readonly provider: string;
    readonly kind: string;
    readonly externalId: string;
    readonly url: string | null;
    readonly title?: string | null;
    readonly keys?: readonly { readonly keyKind: string; readonly keyValue: string }[];
  },
): Promise<void> {
  const [object] = await db()
    .insert(integrationObjects)
    .values({
      userId,
      provider: args.provider,
      kind: args.kind,
      externalId: args.externalId,
      stateCategory: "active",
      title: args.title ?? null,
      url: args.url,
    })
    .returning({ id: integrationObjects.id });

  if (!object) throw new Error("[stored-rows] the object row returned no id");

  for (const key of args.keys ?? []) {
    await db().insert(integrationObjectKeys).values({
      userId,
      objectId: object.id,
      provider: args.provider,
      keyKind: key.keyKind,
      keyValue: key.keyValue,
    });
  }
}

/**
 * One mail the user authored: a `documents` row with the SENT label and a To header, and no
 * `email_triage` row, because triage labels inbox mail only. This is the stored shape of the
 * user's own act, which the footprint outbound leg reads (ADR-0135 D5 amendment, slice 2).
 */
export async function seedSentMail(
  userId: string,
  args: {
    readonly to: string;
    readonly subject: string;
    readonly body: string;
    readonly authoredAt: Date;
  },
): Promise<string> {
  const sourceId = `eval_${randomUUID()}`;

  const [document] = await db()
    .insert(documents)
    .values({
      userId,
      source: "gmail",
      sourceId,
      sourceThreadId: sourceId,
      title: args.subject,
      content: args.body,
      contentHash: `${sourceId}_hash`,
      raw: evalStoredGmailMessage({
        id: sourceId,
        from: "Eval User <yash@example.test>",
        subject: args.subject,
        body: args.body,
        authoredAt: args.authoredAt,
        labelIds: ["SENT"],
        headers: { To: args.to },
      }),
      authoredAt: args.authoredAt,
      metadata: {
        from: "Eval User <yash@example.test>",
        to: args.to,
        snippet: args.body.slice(0, 160),
        labelIds: ["SENT"],
      },
    })
    .returning({ id: documents.id });

  if (!document) throw new Error("[stored-rows] the sent document row returned no id");

  return document.id;
}

/** The Gmail sight a case seeds: proven, or one named way the proof falls short. */
export type EvalGmailSight =
  | "proven"
  | "no-ingestion-state"
  | "coverage-gap"
  | "short-coverage"
  | "stale-sync";

/**
 * One active Google credential with the briefing grant (Gmail and Calendar read) and, unless the case
 * asks for its absence, its `ingestion_state` row, shaped so that `readGmailMailSight` proves or
 * fails sight of the lookback window that ends at `at`. `proven` holds a cursor, no gap, coverage
 * since a day before the window starts, and a sync one minute before `at`. Each other value
 * breaks exactly one of those facts, so a case grades one sight gap at a time.
 */
export async function seedGmailSight(
  userId: string,
  args: { readonly at: Date; readonly lookbackDays: number; readonly sight: EvalGmailSight },
): Promise<void> {
  const day = 24 * 60 * 60 * 1000;
  const windowStart = args.at.getTime() - args.lookbackDays * day;

  const [credential] = await db()
    .insert(integrationCredentials)
    .values({
      userId,
      provider: "google",
      accountId: `eval_${randomUUID()}`,
      accountLabel: "yash@example.test",
      // Unsealed on purpose: the sight read never opens the token, and a read that does open
      // it (the briefing's calendar read) fails to open it and degrades, with no network call.
      accessToken: sql`'eval-token'`,
      // A Google row lists as connected only with a refresh token (`listCredentials`).
      refreshToken: sql`'eval-refresh-token'`,
      // The briefing grant, so the gather sees a connected Gmail and Calendar, not a missing
      // scope that would add a repair row to the morning gate.
      scopes: [...GOOGLE_FEATURE_SCOPES.briefing],
      status: "active",
    })
    .returning({ id: integrationCredentials.id });

  if (!credential) throw new Error("[stored-rows] the credential row returned no id");

  if (args.sight === "no-ingestion-state") return;

  await db()
    .insert(ingestionState)
    .values({
      credentialId: credential.id,
      userId,
      provider: "google",
      stream: "messages",
      state: { historyId: "1000", coverageGap: args.sight === "coverage-gap" },
      coverageSince: new Date(
        args.sight === "short-coverage" ? windowStart + 30 * day : windowStart - day,
      ),
      lastSyncAt: new Date(args.at.getTime() - (args.sight === "stale-sync" ? 60 : 1) * 60_000),
    });
}
