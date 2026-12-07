/**
 * The fields a finished dispatch adds to a `chat.tool` event. Chat and sub-agent cards must derive
 * them the same way.
 */

import type { CompletedToolCall } from "@alfred/assistant/tool-runtime";
import type { ApprovalReason, ChatConnectNudge, ScriptSources } from "@alfred/contracts";
import { preview } from "./tool-preview";

export interface ToolEventOutcome {
  status: "succeeded" | "failed";
  resultPreview: string;
  /** `resultPreview` lost data. It may still parse, so a reader cannot tell otherwise. */
  resultTruncated?: true | undefined;
  /** Bytes were stripped from the result (ADR-0070). */
  sanitized?: true | undefined;
  /** Rejected before it ran; the client removes the card. */
  nonExecution?: true | undefined;
  /** The repairs shown to the user as offers (ADR-0138). Absent when there are none. */
  connectNudges?: ChatConnectNudge[] | undefined;
  /**
   * Why a card asked (ADR-0130 amendment (c)). Only the saved turn log keeps it: the saved reply
   * derives the settings from current policy. The live event does not carry it.
   */
  approvalReason?: ApprovalReason | undefined;
  /**
   * The args the card shows when an approval edit changed them. It replaces the `started`
   * preview, so a card never names an operation that did not run.
   */
  argsPreview?: string | undefined;
  /**
   * The web pages of a `system.code_run` script (ADR-0124). Outside `resultPreview`, because the
   * preview prunes long arrays and cuts long strings, and a cut URL does not resolve.
   */
  scriptSources?: ScriptSources | undefined;
}

export function toolEventOutcome(completion: CompletedToolCall): ToolEventOutcome {
  const result = preview(completion.result);

  return {
    status: completion.status,
    resultPreview: result.text,
    resultTruncated: result.truncated ? true : undefined,
    sanitized: completion.sanitized ? true : undefined,
    nonExecution: completion.nonExecution ? true : undefined,
    connectNudges: completion.connectNudges.length > 0 ? completion.connectNudges : undefined,
    approvalReason: completion.approvalCause?.reason,
    argsPreview:
      completion.executedInput === undefined ? undefined : preview(completion.executedInput).text,
    scriptSources: completion.effects.scriptSources,
  };
}
