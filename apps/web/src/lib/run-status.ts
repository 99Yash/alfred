import type { EffectOutcome, RunStatus } from "@alfred/contracts";
import {
  Ban,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleDotDashed,
  CircleQuestionMark,
  CircleMinus,
  Clock,
  OctagonAlert,
  Undo2,
  type LucideIcon,
} from "lucide-react";

export type StateTone = "green" | "purple" | "amber" | "red" | "muted";

/**
 * The mark of one state: a glyph in the tone's color. `live` pings while the state lasts. `settle`
 * pops the glyph in when the state arrives on screen, not when the page loads with it.
 */
export interface StateDisplay {
  readonly label: string;
  readonly tone: StateTone;
  readonly icon: LucideIcon;
  readonly motion: "live" | "settle" | null;
}

/**
 * One label, tone, and mark per run status, shared by every live-status surface. A dashed ring
 * waits for someone: the queue, or the owner. A dot pings while the run works.
 */
export const RUN_STATUS_DISPLAY = {
  pending: { label: "Queued", tone: "muted", icon: CircleDotDashed, motion: null },
  runnable: { label: "Queued", tone: "muted", icon: CircleDotDashed, motion: null },
  running: { label: "Running", tone: "purple", icon: CircleDot, motion: "live" },
  waiting: { label: "Waiting", tone: "amber", icon: CircleDashed, motion: null },
  deferred: { label: "Deferred", tone: "amber", icon: Clock, motion: null },
  blocked: { label: "Blocked", tone: "amber", icon: OctagonAlert, motion: null },
  completed: { label: "Completed", tone: "green", icon: CircleCheck, motion: "settle" },
  failed: { label: "Failed", tone: "red", icon: CircleAlert, motion: null },
  cancelled: { label: "Cancelled", tone: "muted", icon: Ban, motion: null },
} as const satisfies Record<RunStatus, StateDisplay>;

/**
 * One mark per write outcome: the steps of a run that the history lists. The labels are the
 * words the list showed before it had marks.
 */
export const EFFECT_OUTCOME_DISPLAY = {
  planned: { label: "Planned", tone: "muted", icon: CircleDotDashed, motion: null },
  awaiting_approval: {
    label: "Awaiting Approval",
    tone: "amber",
    icon: CircleDashed,
    motion: null,
  },
  dispatching: { label: "Dispatching", tone: "purple", icon: CircleDot, motion: "live" },
  succeeded: { label: "Succeeded", tone: "green", icon: CircleCheck, motion: "settle" },
  failed: { label: "Failed", tone: "red", icon: CircleAlert, motion: null },
  unknown: { label: "Unknown", tone: "purple", icon: CircleQuestionMark, motion: null },
  superseded: { label: "Superseded", tone: "muted", icon: CircleMinus, motion: null },
  compensated: { label: "Compensated", tone: "muted", icon: Undo2, motion: null },
  refused: { label: "Refused", tone: "red", icon: Ban, motion: null },
} as const satisfies Record<EffectOutcome, StateDisplay>;
