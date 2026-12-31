import type {
  BriefingAskRecord,
  BriefingClosedLoop,
  BriefingGather,
  BriefingSlot,
  ChatConnectNudge,
  FullBriefing,
  IanaTimezone,
} from "@alfred/contracts";
import { db, type DbRoot, type DbTransaction } from "@alfred/db";
import { runAtomic, type DbRunner } from "@alfred/db/helpers";
import {
  agentRuns,
  briefings,
  runIsNotTerminal,
  type Briefing,
  type NewBriefing,
} from "@alfred/db/schemas";
import { and, eq, inArray, sql } from "drizzle-orm";
import { recordSentAsks } from "./ask-store";

/** `Briefing` without the lifecycle dates. */
export type BriefingRow = Omit<Briefing, "createdAt" | "updatedAt">;

export type BeginBriefingResult =
  | { action: "created"; row: BriefingRow }
  | { action: "retry"; row: BriefingRow }
  | { action: "skip_terminal"; row: BriefingRow }
  | { action: "resume"; row: BriefingRow };

export async function beginBriefing(args: {
  userId: string;
  briefingDate: string;
  slot: BriefingSlot;
  timezone: IanaTimezone;
  agentRunId?: string;
}): Promise<BeginBriefingResult> {
  const inserted = await db()
    .insert(briefings)
    .values({
      userId: args.userId,
      briefingDate: args.briefingDate,
      slot: args.slot,
      timezone: args.timezone,
      status: "pending",
      agentRunId: args.agentRunId,
    })
    .onConflictDoNothing({
      target: [briefings.userId, briefings.briefingDate, briefings.slot],
    })
    .returning();

  const insertedRow = inserted[0];

  if (insertedRow) return { action: "created", row: rowToBriefing(insertedRow) };

  const existing = await getBriefingByUserDateSlot(args.userId, args.briefingDate, args.slot, db());

  if (!existing) {
    throw new Error(
      `[briefing.store] conflict path found no row user=${args.userId} date=${args.briefingDate} slot=${args.slot}`,
    );
  }

  if (existing.status === "sent" || existing.status === "suppressed") {
    return { action: "skip_terminal", row: existing };
  }

  if (existing.status === "failed") {
    const retry = await updateBriefing(existing.id, {
      status: "pending",
      timezone: args.timezone,
      watermarkAt: null,
      gather: null,
      closedLoops: [],
      breakingSummary: null,
      fullBriefing: null,
      model: null,
      composeFallback: false,
      sendDecision: null,
      gateReason: null,
      emailSendId: null,
      agentRunId: args.agentRunId,
    });

    return { action: "retry", row: retry };
  }

  if (args.agentRunId === undefined || existing.agentRunId === args.agentRunId) {
    return { action: "resume", row: existing };
  }

  // The resuming run owns the row now, so its terminal closure can fail the row (SM-11).
  const resumed = await updateBriefing(existing.id, { agentRunId: args.agentRunId });

  return { action: "resume", row: resumed };
}

export async function markBriefingGathering(args: {
  briefingId: string;
  gather: BriefingGather;
  closedLoops: BriefingClosedLoop[];
}): Promise<BriefingRow> {
  return updateBriefing(args.briefingId, {
    status: "gathering",
    gather: args.gather,
    closedLoops: args.closedLoops,
  });
}

export async function markBriefingComposing(briefingId: string): Promise<BriefingRow> {
  return updateBriefing(briefingId, {
    status: "composing",
  });
}

export async function markBriefingComposed(args: {
  briefingId: string;
  breakingSummary: string;
  /** A new run can resume this row without the composing run's checkpoint. */
  fullBriefing: FullBriefing & { composeRepairs: ChatConnectNudge[] };
  model: string;
  composeFallback: boolean;
  /**
   * The frozen window end this prose covers, so a resume stops the watermark here, not at now (#158).
   * Safe before send: watermark reads only see `sent` and `suppressed` rows.
   * Omit to leave the column alone.
   */
  watermarkAt?: Date | null;
}): Promise<BriefingRow> {
  return updateBriefing(args.briefingId, {
    status: "composed",
    breakingSummary: args.breakingSummary,
    fullBriefing: args.fullBriefing,
    model: args.model,
    composeFallback: args.composeFallback,
    ...(args.watermarkAt !== undefined ? { watermarkAt: args.watermarkAt } : {}),
  });
}

export async function markBriefingSent(args: {
  briefingId: string;
  emailSendId: string | null;
  watermarkAt: Date;
  gateReason?: string | null;
  /** What the prose named. It is written with the `sent` status, or not at all. */
  asks: BriefingAskRecord;
  /**
   * After a send-time downgrade, patch the headline, body, and citations to what went out.
   * Other fields, including connection notices, stay. Otherwise the next slot treats a dropped
   * item as delivered, or the stored briefing loses content that the email carried.
   */
  downgraded?: {
    breakingSummary: string;
    headline: string;
    surfacedDocumentIds: string[];
  };
}): Promise<BriefingRow> {
  return runAtomic(db(), async (tx) => {
    const row = await markRowSent(args, tx);

    await recordSentAsks(tx, {
      userId: row.userId,
      briefingId: row.id,
      record: args.asks,
      at: args.watermarkAt,
    });

    return row;
  });
}

async function markRowSent(
  args: Parameters<typeof markBriefingSent>[0],
  tx: DbTransaction,
): Promise<BriefingRow> {
  if (!args.downgraded) {
    return updateBriefing(
      args.briefingId,
      {
        status: "sent",
        watermarkAt: args.watermarkAt,
        sendDecision: "sent",
        gateReason: args.gateReason ?? null,
        emailSendId: args.emailSendId,
      },
      tx,
    );
  }

  const current = await tx
    .select({ breakingSummary: briefings.breakingSummary, fullBriefing: briefings.fullBriefing })
    .from(briefings)
    .where(eq(briefings.id, args.briefingId))
    .limit(1);

  const existing = current[0]?.fullBriefing;

  const fullBriefing: FullBriefing = {
    ...existing,
    headline: args.downgraded.headline,
    sections: existing?.sections ?? [],
    surfacedDocumentIds: args.downgraded.surfacedDocumentIds,
  };

  return updateBriefing(
    args.briefingId,
    {
      status: "sent",
      watermarkAt: args.watermarkAt,
      sendDecision: "sent",
      gateReason: args.gateReason ?? null,
      emailSendId: args.emailSendId,
      breakingSummary: args.downgraded.breakingSummary,
      fullBriefing,
    },
    tx,
  );
}

export async function markBriefingSuppressed(args: {
  briefingId: string;
  watermarkAt: Date;
  gateReason: string;
}): Promise<BriefingRow> {
  return updateBriefing(args.briefingId, {
    status: "suppressed",
    watermarkAt: args.watermarkAt,
    sendDecision: "suppressed",
    gateReason: args.gateReason,
    emailSendId: null,
  });
}

export async function markBriefingFailed(briefingId: string): Promise<BriefingRow> {
  return updateBriefing(briefingId, {
    status: "failed",
  });
}

/**
 * The terminal closure of a run that ended failed or cancelled outside its step's own
 * `markBriefingFailed`. A row in a live status blocks every retry for the day, so set it `failed`.
 * Only the row that this run owns changes. A `composed` row stays, because a later run resumes it
 * and sends the prose.
 */
export async function failBriefingForRun(args: { userId: string; runId: string }): Promise<void> {
  await db()
    .update(briefings)
    .set({
      status: "failed",
      rowVersion: sql`${briefings.rowVersion} + 1`,
    })
    .where(
      and(
        eq(briefings.userId, args.userId),
        eq(briefings.agentRunId, args.runId),
        inArray(briefings.status, ["pending", "gathering", "composing"]),
      ),
    );
}

export async function getBriefingByUserDateSlot(
  userId: string,
  briefingDate: string,
  slot: BriefingSlot,
  exec: DbRoot | DbTransaction,
): Promise<BriefingRow | null> {
  const rows = await exec
    .select()
    .from(briefings)
    .where(
      and(
        eq(briefings.userId, userId),
        eq(briefings.briefingDate, briefingDate),
        eq(briefings.slot, slot),
      ),
    )
    .limit(1);

  const row = rows[0];

  return row ? rowToBriefing(row) : null;
}

/**
 * True while a run of the slot for this day has not ended. The `briefings` row alone cannot say it:
 * a queued run has no row yet, and a run that will try a step again can hold a `failed` or a
 * `composed` row. A run with no date counts too: `POST /api/agent/runs` does not require one, and the
 * gather step then takes the day on which it runs.
 */
export async function hasLiveBriefingRun(args: {
  userId: string;
  briefingDate: string;
  slot: BriefingSlot;
  workflowSlugs: string[];
  exec: DbRoot | DbTransaction;
}): Promise<boolean> {
  const { userId, briefingDate, slot, workflowSlugs, exec } = args;

  const rows = await exec
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.userId, userId),
        inArray(agentRuns.workflowSlug, workflowSlugs),
        runIsNotTerminal(agentRuns.status),
        sql`${agentRuns.state} @> ${JSON.stringify({ slot })}::jsonb`,
        sql`coalesce(${agentRuns.state}->>'briefingDate', ${briefingDate}) = ${briefingDate}`,
      ),
    )
    .limit(1);

  return rows.length > 0;
}

async function updateBriefing(
  briefingId: string,
  set: Partial<NewBriefing>,
  runner: DbRunner = db(),
): Promise<BriefingRow> {
  const rows = await runner
    .update(briefings)
    .set({
      ...set,
      rowVersion: sql`${briefings.rowVersion} + 1`,
    })
    .where(eq(briefings.id, briefingId))
    .returning();

  const row = rows[0];

  if (!row) throw new Error(`[briefing.store] update returned no row id=${briefingId}`);

  return rowToBriefing(row);
}

function rowToBriefing(row: Briefing): BriefingRow {
  return {
    id: row.id,
    userId: row.userId,
    briefingDate: row.briefingDate,
    slot: row.slot,
    timezone: row.timezone,
    status: row.status,
    watermarkAt: row.watermarkAt,
    gather: row.gather ?? null,
    closedLoops: row.closedLoops,
    breakingSummary: row.breakingSummary,
    fullBriefing: row.fullBriefing ?? null,
    model: row.model,
    composeFallback: row.composeFallback,
    sendDecision: row.sendDecision ?? null,
    gateReason: row.gateReason,
    emailSendId: row.emailSendId,
    agentRunId: row.agentRunId,
    rowVersion: row.rowVersion,
  };
}
