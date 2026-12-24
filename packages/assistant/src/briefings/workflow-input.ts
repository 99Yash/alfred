import type { BriefingSlot } from "@alfred/contracts";
import { z } from "zod";
import { isLocalDateKey } from "@alfred/assistant/time";

/** The slot is not an input: each slot is its own workflow. */
export const briefingWorkflowInputSchema = z.object({
  /**
   * The user's local date this briefing is for; part of the idempotency key.
   * Omit it and the workflow computes it. The cron start passes it so both agree.
   */
  briefingDate: z
    .string()
    // Not a regex: "2026-02-30" passes a regex and `Date.UTC` silently rolls it over.
    .refine(isLocalDateKey, "expected an existing calendar day, YYYY-MM-DD")
    .optional(),
  /** `cron` from `workflows.tick`; `manual` from the button; `forced` from the smoke script. */
  reason: z.enum(["cron", "manual", "forced"]).default("cron"),
  /**
   * `dryRun` skips send and leaves the row `composed`. `fetchLatestWatermark` ignores that
   * state, so the next real run still sees the full window. Use it for prompt work.
   */
  dryRun: z.boolean().default(false),
});

interface BriefingRunRequest {
  brief: string;
  input: z.input<typeof briefingWorkflowInputSchema>;
}

/** The brief and the input of a briefing run, the same for a cron run and a manual one. */
export function briefingRunRequest(args: {
  slot: BriefingSlot;
  briefingDate: string;
  reason: "cron" | "manual";
}): BriefingRunRequest {
  const { slot, briefingDate, reason } = args;

  return {
    brief: `${slot} briefing for ${briefingDate} (${reason})`,
    input: { briefingDate, reason },
  };
}
