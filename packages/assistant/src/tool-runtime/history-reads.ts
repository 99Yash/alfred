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
  listNotes(userId: string, input: ListNotesInput): Promise<NotePage>;
  findNotes(userId: string, input: FindNotesInput): Promise<NotePage>;
  /** Null for an id that is not a Note of the user. */
  getNote(userId: string, noteId: string): Promise<NoteDetailOutput | null>;
  /** The user Note as a prompt block with the days of the zone, or an empty string. */
  userNoteGrounding(userId: string, timezone: IanaTimezone): Promise<string>;
}

/**
 * The element of a changed user Note in the transcript of a run. The URL check drops it, because a
 * Note never authorizes a URL.
 */
export const USER_NOTE_CHANGE_TAG = "user_note_change";

export const historyReaders = bootPort<HistoryReads>("history reads");
