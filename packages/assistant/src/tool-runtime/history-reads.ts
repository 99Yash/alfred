import type {
  ActivityList,
  BriefingOutput,
  FindNotesInput,
  IanaTimezone,
  ListNotesInput,
  NoteDetailOutput,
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
  /** Null for an id that is not a Note of the user. */
  getNote(userId: string, timezone: IanaTimezone, noteId: string): Promise<NoteDetailOutput | null>;
  /** The user Note as a prompt block with the days of the zone, or an empty string. */
  userNoteGrounding(userId: string, timezone: IanaTimezone): Promise<string>;
}

/**
 * Marks a runtime note to the model. It is a user-role message because the transcript must end
 * in a user turn and there is no tool call to answer. The user never sees it. The URL check drops
 * each one, because its text comes from the runtime or from a model, not from the user.
 */
export const SYSTEM_NOTE_PREFIX = "[system] ";

export const historyReaders = bootPort<HistoryReads>("history reads");
