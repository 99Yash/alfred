import { UNTRUSTED_TEXT_RULE, untrustedText } from "@alfred/ai";
import { escapeMarkupAttribute } from "@alfred/contracts";
import { z } from "zod";
import { JUDGMENT_REASON_MAX_CHARS, itemText, type HarnessPrompt, type PackItem } from "./gather";

/**
 * The completeness check (docs/theory/harness.md section 1, case 3; section 3.7, "Omission").
 * An escalated step writes a report from its pack. Then Haiku checks that the report states each
 * pack item that is marked required. The citation check of Gather does not catch an omission, so
 * this check does. The caller runs it on Haiku with this schema; a missing item goes back to the
 * run as a failed check (section 3.7: a failed check is an escalation point).
 */

export const completenessVerdictSchema = z.object({
  missing: z
    .array(
      z.object({
        id: z.string().min(1).describe("The id of a required item that the report does not state."),
        reason: z
          .string()
          .min(1)
          .max(JUDGMENT_REASON_MAX_CHARS)
          .describe("One sentence: what the report leaves out."),
      }),
    )
    .describe(
      "Every required item that the report does not state. Empty when the report states all of them.",
    ),
});

const COMPLETENESS_INSTRUCTIONS = [
  "You check a report that Alfred, the user's personal assistant, wrote for the user. You do not rewrite it.",
  "You get the report and a list of required items. Each required item is a fact or a recommendation that the report must state.",
  [
    "Rules:",
    "- An item is stated when a reader of the report learns its fact: the numbers, the dates, and the names that the item gives. Other words are fine.",
    "- An item is missing when the report leaves it out, states only part of it (for example, the change but not its size), or states it wrongly.",
    "- Check only the required items. Do not grade the style or anything else.",
    "- List each missing item with its id. When the report states every item, return an empty list.",
  ].join("\n"),
  UNTRUSTED_TEXT_RULE,
].join("\n\n");

/** The check call. Only the required items go to the checker. */
export function buildCompletenessCheckPrompt(args: {
  report: string;
  pack: readonly PackItem[];
}): HarnessPrompt {
  const required = args.pack
    .filter((item) => item.required)
    .map(
      (item) =>
        `<required id="${escapeMarkupAttribute(item.id)}">${itemText(item, "quote", item.quote)}</required>`,
    );

  return {
    instructions: COMPLETENESS_INSTRUCTIONS,
    prompt: [
      `<required_items>\n${required.join("\n")}\n</required_items>`,
      // A model wrote the report after it read outside text.
      untrustedText({ source: "model", field: "report" }, args.report),
    ].join("\n\n"),
  };
}
