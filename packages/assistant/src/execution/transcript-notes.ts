import type { StoredUserMessage, TranscriptMessage } from "@alfred/ai";
import { USER_NOTE_CHANGE_TAG } from "@alfred/assistant/tool-runtime/history-reads";
import { z } from "zod";

/**
 * Marks a runtime note to the model. It is a user-role message because the transcript must end
 * in a user turn and there is no tool call to answer. The user never sees it.
 */
const SYSTEM_NOTE_PREFIX = "[system] ";

/** True for a runtime note. A note is never the user's request (ADR-0130 amendment (g)). */
export function isSystemNote(
  message: TranscriptMessage | undefined,
): message is StoredUserMessage & { content: string } {
  return (
    message?.role === "user" &&
    typeof message.content === "string" &&
    message.content.startsWith(SYSTEM_NOTE_PREFIX)
  );
}

/**
 * Join a runtime note at the tail instead of adding a second user turn; providers treat two
 * differently.
 * A real user message is never merged into.
 */
export function appendSystemNote(
  transcript: readonly TranscriptMessage[],
  text: string,
): TranscriptMessage[] {
  const last = transcript.at(-1);

  if (last && isSystemNote(last)) {
    return [
      ...transcript.slice(0, -1),
      { ...last, content: `${last.content}\n\n${SYSTEM_NOTE_PREFIX}${text}` },
    ];
  }

  return [...transcript, { role: "user", content: `${SYSTEM_NOTE_PREFIX}${text}` }];
}

/** The user Note in the pinned prompt of a run, and the latest one that the run was told. */
export const runUserNoteSchema = z.object({ pinned: z.string(), told: z.string() });

type RunUserNote = z.infer<typeof runUserNoteSchema>;

interface UserNoteUpdate {
  transcript: TranscriptMessage[];
  /** Undefined on a run that an older build pinned. */
  userNote: RunUserNote | undefined;
}

const userNoteChange = (current: string): string =>
  [
    `<${USER_NOTE_CHANGE_TAG}>`,
    "The user Note changed during this run. This version replaces each earlier one, also the one in your instructions. A statement that is not here no longer holds.",
    current || "No statement holds now.",
    `</${USER_NOTE_CHANGE_TAG}>`,
  ].join("\n");

/**
 * Tell a run that its user Note changed, before its next model call (owner, 2026-12-30). The pinned
 * prompt stays, so the cache stays. The note goes in one time for each change, and again when a
 * compaction removed it. A run that an older build pinned has no Note, so it gets no change.
 */
export function withUserNoteChange(
  transcript: TranscriptMessage[],
  note: RunUserNote | undefined,
  current: string,
): UserNoteUpdate {
  if (note === undefined) return { transcript, userNote: note };
  const text = userNoteChange(current);

  const known =
    current === note.told &&
    (current === note.pinned ||
      transcript.some((message) => isSystemNote(message) && message.content.includes(text)));

  if (known) return { transcript, userNote: note };

  return {
    transcript: appendSystemNote(transcript, text),
    userNote: { ...note, told: current },
  };
}
