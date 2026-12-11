import {
  humanizeSlug,
  isBlockedRunCode,
  isRunDeferReason,
  type EffectReceipt,
  type WorkflowRunHistoryRow,
  type WorkflowRunHistoryOutcome,
  type WorkflowRunHistoryTrigger,
} from "@alfred/contracts";
import { shortId, triggerLabel } from "~/components/approvals/format";
import { formatDateTime } from "~/lib/date-format";
import { RUN_STATUS_DISPLAY } from "~/lib/run-status";
import type { WorkflowIconTone } from "./workflow-icon";

export interface RunHeadline {
  title: string;
  detail: string | null;
  tone: WorkflowIconTone;
}

function outcomeHeadline(
  outcome: WorkflowRunHistoryOutcome,
  effects: readonly EffectReceipt[],
): RunHeadline {
  switch (outcome.kind) {
    case "completed":
      return { title: "Completed", detail: outcome.summary, tone: "green" };
    case "no_change":
      return { title: "No changes", detail: outcome.summary, tone: "muted" };
    case "deferred": {
      // A stored code is an open string. A code this build does not know shows as stored.
      const reason = isRunDeferReason(outcome.code) ? humanizeSlug(outcome.code) : outcome.code;

      return {
        title: "Deferred",
        detail: outcome.retryAt
          ? `${reason}. Retries ${formatDateTime(outcome.retryAt, { today: "sentence" })}.`
          : reason,
        tone: "amber",
      };
    }

    case "blocked":
      return {
        title: "Blocked",
        detail: isBlockedRunCode(outcome.code) ? humanizeSlug(outcome.code) : outcome.code,
        tone: "amber",
      };
    case "failed":
      return { title: "Failed", detail: outcome.safeMessage, tone: "red" };
    case "cancelled": {
      // Nothing lands after the terminal write, so this count is final.
      const landed = effects.filter((effect) => effect.outcome === "succeeded").length;
      const unknown = outcome.unknownEffects.length;

      const parts = [
        landed === 0 ? "No write landed before the cancel." : `${landed} write(s) landed first.`,
        unknown > 0 ? `${unknown} write(s) have no observed result.` : null,
      ].filter((part): part is string => part !== null);

      return { title: "Cancelled", detail: parts.join(" "), tone: "muted" };
    }

    case "unknown_write_outcome":
      return {
        title: "Write result unknown",
        detail:
          "A write reached the provider and its result was never observed. Alfred will not retry it.",
        tone: "red",
      };
    default:
      // Run history arrives as an unparsed HTTP response, so a newer server outcome can reach this clause.
      return { title: "Unknown outcome", detail: null, tone: "muted" };
  }
}

/** The frozen outcome if there is one, else the live status. */
export function runHeadline(row: WorkflowRunHistoryRow): RunHeadline {
  if (row.outcome) return outcomeHeadline(row.outcome, row.effects);

  const { label, tone } = RUN_STATUS_DISPLAY[row.status];

  return { title: label, detail: null, tone };
}

/** The schedule instant, the event id, or the signal. */
export function triggerIdentity(trigger: WorkflowRunHistoryTrigger | null): string {
  if (!trigger) return "Trigger unknown";
  const label = triggerLabel(trigger);

  switch (trigger.kind) {
    case "cron":
      return `${label} for ${formatDateTime(trigger.scheduledFor, { today: "sentence" })}`;
    case "event":
      return `${label} · ${shortId(trigger.eventId)}`;
    case "on_signal":
      return `${label} · ${trigger.signalName}`;
    case "manual":
      return label;
    default:
      // Run history arrives as an unparsed HTTP response, so a newer trigger kind can reach this clause.
      return label;
  }
}

/** A built-in revision is active at seed, so it gets no state (owner, 2026-12-11). */
export function revisionLabel(row: WorkflowRunHistoryRow): string {
  if (row.revisionNumber === null) return "Built-in";

  if (row.revisionKind === "builtin") return `Built-in · Revision ${row.revisionNumber}`;

  const state = row.isPublished ? "published" : row.isCurrent ? "current" : "superseded";

  return `Revision ${row.revisionNumber} · ${state}`;
}

export function timingLabel(row: WorkflowRunHistoryRow): string {
  const started = formatDateTime(row.startedAt ?? row.createdAt, { today: "sentence" });

  return row.endedAt
    ? `${started} → ${formatDateTime(row.endedAt, { today: "sentence" })}`
    : started;
}

export interface EffectCount {
  key: "succeeded" | "awaiting" | "rejected" | "failed" | "unknown";
  label: string;
  count: number;
  tone: "green" | "amber" | "red" | "purple";
}

/** Count write receipts into the five states a user cares about. */
export function effectCounts(effects: readonly EffectReceipt[]): EffectCount[] {
  const tally = { succeeded: 0, awaiting: 0, rejected: 0, failed: 0, unknown: 0 };

  for (const effect of effects) {
    if (effect.outcome === "succeeded") tally.succeeded += 1;
    else if (effect.outcome === "awaiting_approval") tally.awaiting += 1;
    else if (effect.status === "rejected" || effect.outcome === "refused") tally.rejected += 1;
    else if (effect.outcome === "failed") tally.failed += 1;
    else if (effect.outcome === "unknown") tally.unknown += 1;
  }

  const all: EffectCount[] = [
    { key: "succeeded", label: "succeeded", count: tally.succeeded, tone: "green" },
    { key: "awaiting", label: "waiting", count: tally.awaiting, tone: "amber" },
    { key: "rejected", label: "rejected", count: tally.rejected, tone: "red" },
    { key: "failed", label: "failed", count: tally.failed, tone: "red" },
    { key: "unknown", label: "unknown", count: tally.unknown, tone: "purple" },
  ];

  return all.filter((entry) => entry.count > 0);
}
