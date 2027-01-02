import type {
  ActivityList,
  BriefingOutput,
  FindNotesInput,
  GetNoteInput,
  GetNoteResult,
  IanaTimezone,
  GetThingResult,
  ListNotesInput,
  ListThingsInput,
  NotePage,
  ThingKindLine,
  ThingList,
  ThingMatches,
} from "@alfred/contracts";
import type { ActivityWindow } from "@alfred/assistant/connections";
import { bootPort } from "@alfred/assistant/boot-port";
import type { SystemToolRequest } from "./index";

/** The user Note for a prompt. */
export interface UserNoteGrounding {
  /** The statement lines only. A run compares them to find a change that it must know. */
  front: string;
  /**
   * The prompt block, with `front` as one paragraph between blank lines. It is empty when no
   * statement holds now.
   */
  text: string;
}

/**
 * Surface: chat, briefing, and workflows.
 * Owns/hides: the reads of Alfred's outputs, the Notes, the things, and the activity record.
 * Why the seam: keeps tool-runtime independent of the briefing and knowledge stores.
 * Wiring: runtime/adapters/system-tool-product.ts installs, internal/tools/history.ts, internal/tools/things.ts, and execution/workflows/user-authored-brief.ts read.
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
  matchThings(userId: string, query: string): Promise<ThingMatches>;
  thingKinds(userId: string): Promise<ThingKindLine[]>;
  listThings(userId: string, input: ListThingsInput): Promise<ThingList>;
  getThing(userId: string, ref: string): Promise<GetThingResult>;
  /** The user Note as a prompt block with the days of the zone. */
  userNoteGrounding(userId: string, timezone: IanaTimezone): Promise<UserNoteGrounding>;
}

export const historyReaders = bootPort<HistoryReads>("history reads");
