import {
  humanizeToolName,
  isWriteRiskTier,
  type JsonObject,
  mcpCallInput,
  mcpRemoteToolPhrase,
  type ToolName,
  type ToolRiskTier,
  jsonObjectSchema,
} from "@alfred/contracts";
import { capitalize } from "~/lib/strings";

/**
 * Input-aware card titles, e.g. "Run 5 rows…" instead of "Append values".
 * Other tools use `humanizeToolName`. Decision actions stay uniform (ADR-0034).
 */
const TITLE_OVERRIDES = new Map<ToolName, (input: JsonObject) => string>([
  [
    "mcp.call",
    (input) => {
      const parsed = mcpCallInput.safeParse(input);

      if (!parsed.success) return "Call a connected tool";

      return capitalize(`run ${mcpRemoteToolPhrase(parsed.data.remoteName)}`);
    },
  ],
]);

/** The input-aware override, else the humanized tool name. */
export function cardTitle(toolName: ToolName, input: unknown): string {
  const parsed = jsonObjectSchema.safeParse(input);
  const override = TITLE_OVERRIDES.get(toolName);

  if (override && parsed.success) return override(parsed.data);

  return capitalize(humanizeToolName(toolName));
}

/** "Append values", never the raw `integrations.sheets.appendValues`. */
export function toolChipLabel(toolName: ToolName): string {
  return capitalize(humanizeToolName(toolName));
}

/**
 * Short verbs for the approve button, e.g. "Add rows". A tool not listed here gets
 * the generic "Approve". Keep each one short enough for a button.
 */
const APPROVE_VERBS = new Map<ToolName, string>([
  ["integrations.sheets.appendValues", "Add rows"],
  ["integrations.vercel.redeploy", "Redeploy"],
  ["alfred.workflows.activate", "Activate"],
]);

/**
 * The approve button's label, shared by the chat dock and the `/approvals` card: the tool's
 * verb ("Create event") when it has one, else the generic label for its tier.
 */
export function approveButtonLabel(
  toolName: ToolName,
  riskTier: ToolRiskTier,
  edited: boolean,
  mayHaveRun: boolean,
): string {
  if (edited && toolName === "alfred.workflows.activate") return "Review changes";

  // The call started once and did not finish, so approve repeats it.
  if (mayHaveRun) return edited ? "Run changes" : "Run again";

  if (edited) return isWriteRiskTier(riskTier) ? "Approve changes" : "Allow changes";

  return APPROVE_VERBS.get(toolName) ?? (isWriteRiskTier(riskTier) ? "Approve" : "Allow once");
}
