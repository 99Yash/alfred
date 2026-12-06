import { UNTRUSTED_TEXT_RULE, untrustedText } from "@alfred/ai";
import { escapeMarkupText } from "@alfred/contracts";
import { z } from "zod";
import { JUDGMENT_REASON_MAX_CHARS, type HarnessPrompt } from "./gather";

/**
 * The "only if" gate for a watched read (docs/theory/harness.md sections 5.2 and 5.4). Code polls a
 * read-only tool and fires the gate only when the result differs from the last one. Code does not
 * diff the structure, because it does not know the shape. Haiku 5.5 at `high` reads the brief, the
 * old result, and the new result, and decides whether the change matters to the brief. A "no" is
 * a quiet run, and its reason goes in the run record.
 */

export const changeGateVerdictSchema = z.object({
  reason: z
    .string()
    .min(1)
    .max(JUDGMENT_REASON_MAX_CHARS)
    .describe(
      "One or two sentences: what changed, and why it matters or does not matter to the brief.",
    ),
  significant: z.boolean().describe("True when the change matters to the brief."),
});

const CHANGE_GATE_INSTRUCTIONS = [
  "You are the gate before a background run of Alfred, the user's personal assistant. A watched read returned a result that differs from the last one. You decide whether the change matters to the user's brief. You do not do the brief.",
  [
    "Rules:",
    "- Say no when only a timestamp, an id, a cursor, an ETag, or the order of a list changed, or when a number moved by an amount that is normal noise for it.",
    "- Say yes when a change is one that the brief asks about, or when a fact the brief depends on changed: a status, a setting, a count that matters, a number that moved far from its usual value.",
    "- A change can matter to one brief and not to another. Judge only against this brief.",
    "- Write the reason first, then the verdict.",
  ].join("\n"),
  UNTRUSTED_TEXT_RULE,
].join("\n\n");

/** The gate call. The caller runs it on Haiku at `high` with this schema. */
export function buildChangeGatePrompt(args: {
  brief: string;
  previous: string;
  current: string;
}): HarnessPrompt {
  return {
    instructions: CHANGE_GATE_INSTRUCTIONS,
    prompt: [
      `<brief>${escapeMarkupText(args.brief)}</brief>`,
      untrustedText({ source: "tool", field: "previous_result" }, args.previous),
      untrustedText({ source: "tool", field: "current_result" }, args.current),
    ].join("\n\n"),
  };
}
