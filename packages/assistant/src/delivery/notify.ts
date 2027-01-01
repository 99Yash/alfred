import { db } from "@alfred/db";
import { emailSends, type NotificationKind } from "@alfred/db/schemas";
import { serverEnv } from "@alfred/env/server";
import { and, eq, ne, sql } from "drizzle-orm";
import type { Attachment } from "resend";
import { getResendClient } from "./resend-client";
import { toMessage, type JsonObject } from "@alfred/contracts";
import { userIdentity } from "@alfred/assistant/settings";

/** Add a kind in `NOTIFICATION_KINDS` (`@alfred/db`), with an idempotency-key convention. */
export type { NotificationKind };

export interface NotifyArgs {
  userId: string;
  kind: NotificationKind;
  /** A repeat key for the same user is a no-op once sent. */
  idempotencyKey: string;
  subject: string;
  html: string;
  /** Required: Resend penalizes HTML-only sends. */
  text: string;
  /** Stored with the request, not sent. The result gives the payload of the request that was accepted. */
  payload?: JsonObject;
  /** Defaults to the user's account email. */
  toAddress?: string;
  /** Where a reply goes. Unset means the sender. */
  replyTo?: string[];
  /** Passed to Resend as is. An entry with a `path` makes Resend fetch the file. */
  attachments?: Attachment[];
}

/** What a compose function hands to `notify`. */
export type ComposedEmail = Pick<NotifyArgs, "subject" | "html" | "text">;

/**
 * `accepted` is the payload of the request that the provider accepted. It can be an earlier request
 * than this call, so a caller that records what the user got must read it. On a `duplicate`, null
 * says that another request holds the key right now, so nothing is delivered yet.
 * `outcomeUnknown`: the provider did not answer, so the email can be out.
 */
export type NotifyResult =
  | { status: "sent"; emailSendId: string; providerMessageId: string | null; accepted: unknown }
  | { status: "duplicate"; emailSendId: string; accepted: unknown }
  | { status: "failed"; emailSendId: string; error: string; outcomeUnknown: boolean };

/**
 * Send through Resend, idempotent in the DB and at the provider.
 * The row exists before the send, so a crash leaves a `queued` row to retry.
 * Resend's `Idempotency-Key` makes that retry safe if the send landed: the same body returns the
 * first response, and a re-rendered body returns `invalid_idempotent_request`, which also proves
 * the first send landed. `sent` is terminal; no later write in this function moves it.
 *
 * A `queued` row keeps its first payload, because the outcome of that request is not known. A
 * `failed` row takes the new payload, because the provider refused the earlier request.
 */
export async function notify(args: NotifyArgs): Promise<NotifyResult> {
  const env = serverEnv();

  const toAddress = args.toAddress ?? (await userIdentity({ userId: args.userId })).primaryEmail;

  // Reclaim a `queued` or `failed` row. Only a `sent` row is a duplicate.
  const upserted = await db()
    .insert(emailSends)
    .values({
      userId: args.userId,
      kind: args.kind,
      idempotencyKey: args.idempotencyKey,
      toAddress,
      subject: args.subject,
      payload: args.payload ?? {},
      status: "queued",
    })
    .onConflictDoUpdate({
      target: [emailSends.userId, emailSends.idempotencyKey],
      set: {
        status: "queued",
        error: null,
        payload: sql`case when ${emailSends.status} = 'failed' then excluded.payload else ${emailSends.payload} end`,
      },
      setWhere: ne(emailSends.status, "sent"),
    })
    .returning({ id: emailSends.id, payload: emailSends.payload });

  const queued = upserted[0];

  if (!queued) {
    // Nothing returned: the row is already `sent`.
    const existing = await db()
      .select({ id: emailSends.id, payload: emailSends.payload })
      .from(emailSends)
      .where(
        and(eq(emailSends.userId, args.userId), eq(emailSends.idempotencyKey, args.idempotencyKey)),
      );

    const row = existing[0];

    if (!row) {
      // The row was deleted between the upsert and the select. Transient.
      throw new Error("[notify] idempotency-key conflict but no row found on lookup");
    }

    return { status: "duplicate", emailSendId: row.id, accepted: row.payload };
  }

  const emailSendId = queued.id;

  const resend = getResendClient();
  let sendResult: Awaited<ReturnType<typeof resend.emails.send>>;

  try {
    sendResult = await resend.emails.send(
      {
        from: env.RESEND_FROM_EMAIL,
        to: toAddress,
        subject: args.subject,
        html: args.html,
        text: args.text,
        ...(args.replyTo ? { replyTo: args.replyTo } : {}),
        ...(args.attachments?.length ? { attachments: args.attachments } : {}),
        headers: {
          "X-Alfred-Idempotency-Key": args.idempotencyKey,
          "X-Alfred-Kind": args.kind,
        },
      },
      { idempotencyKey: args.idempotencyKey },
    );
  } catch (err) {
    return markUnknown(emailSendId, toMessage(err));
  }

  if (sendResult.error) {
    const { name, message, statusCode } = sendResult.error;

    // Resend accepted an earlier request with this key, and this retry rendered a different body
    // (the shell stamps the render time). The first request is the email the user received, so the
    // row is `sent`. Recording `failed` here would make every later retry fail the same way.
    if (name === "invalid_idempotent_request") {
      await markSent(emailSendId, null);

      return { status: "sent", emailSendId, providerMessageId: null, accepted: queued.payload };
    }

    // Another caller holds this key at Resend right now and owns the outcome.
    if (name === "concurrent_idempotent_requests") {
      return { status: "duplicate", emailSendId, accepted: null };
    }

    // The client reports a lost connection as `application_error`, so the request can have landed.
    if (name === "application_error" || (statusCode !== null && statusCode >= 500)) {
      return markUnknown(emailSendId, `${name}: ${message}`);
    }

    return markFailed(emailSendId, `${name}: ${message}`);
  }

  // Outside the send's `catch`: the email is out, so a failed write here must throw for a retry,
  // never record `failed`.
  const providerMessageId = sendResult.data.id;
  const accepted = args.payload ?? {};
  await markSent(emailSendId, providerMessageId, accepted);

  return { status: "sent", emailSendId, providerMessageId, accepted };
}

async function markSent(
  emailSendId: string,
  providerMessageId: string | null,
  /** The payload of this request, when the provider accepted this one. */
  payload?: JsonObject,
): Promise<void> {
  await db()
    .update(emailSends)
    .set({
      status: "sent",
      ...(providerMessageId !== null ? { providerMessageId } : {}),
      ...(payload !== undefined ? { payload } : {}),
      error: null,
      sentAt: new Date(),
    })
    .where(and(eq(emailSends.id, emailSendId), ne(emailSends.status, "sent")));
}

/** `sent` is terminal: a racing caller that lost at the provider must not overwrite it. */
async function markFailed(
  emailSendId: string,
  message: string,
): Promise<Extract<NotifyResult, { status: "failed" }>> {
  await db()
    .update(emailSends)
    .set({ status: "failed", error: message.slice(0, 1000) })
    .where(and(eq(emailSends.id, emailSendId), ne(emailSends.status, "sent")));

  return { status: "failed", emailSendId, error: message, outcomeUnknown: false };
}

/** The row stays `queued`: a retry with the same key finds out if the first request landed. */
async function markUnknown(
  emailSendId: string,
  message: string,
): Promise<Extract<NotifyResult, { status: "failed" }>> {
  await db()
    .update(emailSends)
    .set({ error: message.slice(0, 1000) })
    .where(and(eq(emailSends.id, emailSendId), ne(emailSends.status, "sent")));

  return { status: "failed", emailSendId, error: message, outcomeUnknown: true };
}
