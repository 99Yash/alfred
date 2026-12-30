import type {
  ActivityList,
  BriefingOutput,
  FindNotesInput,
  GetNoteInput,
  GetNoteResult,
  IanaTimezone,
  ListNotesInput,
  NotePage,
} from "@alfred/contracts";
import type { ActivityWindow } from "@alfred/assistant/connections";
import { bootPort } from "@alfred/assistant/boot-port";
import type { SystemToolRequest } from "./index";

/**
 * Surface: chat, briefing, and workflows.
 * Owns/hides: the reads of Alfred's outputs, the Notes, and the activity record.
 * Why the seam: keeps tool-runtime independent of the briefing and knowledge stores.
 * Wiring: runtime/adapters/system-tool-product.ts installs, internal/tools/history.ts and execution/workflows/user-authored-brief.ts read.
 * See: ADR-0089, ADR-0118.
 */
export interface HistoryReads {
  listBriefings(args: { userId: string; limit: number }): Promise<BriefingOutput[]>;
  listActivity(
    args: { userId: string; window: ActivityWindow; timezone: IanaTimezone },
    input: SystemToolRequest<"alfred.activity.list">["input"],
  ): Promise<ActivityList>;
  listNotes(userId: string, timezone: IanaTimezone, input: ListNotesInput): Promise<NotePage>;
  findNotes(userId: string, timezone: IanaTimezone, input: FindNotesInput): Promise<NotePage>;
  /** `not_found` for an id that is not a Note of the user, and for a Note with nothing to give. */
  getNote(userId: string, timezone: IanaTimezone, input: GetNoteInput): Promise<GetNoteResult>;
  /** The user Note as a prompt block with the days of the zone, or an empty string. */
  userNoteGrounding(userId: string, timezone: IanaTimezone): Promise<string>;
}

export const historyReaders = bootPort<HistoryReads>("history reads");
