import type { StoredUserMessage, TranscriptMessage } from "@alfred/ai";
import type { UserNoteGrounding } from "@alfred/assistant/tool-runtime/history-reads";
import { SYSTEM_NOTE_PREFIX } from "@alfred/contracts";
import { z } from "zod";

/** The element of a changed user Note in the transcript of a run. */
const USER_NOTE_CHANGE_TAG = "user_note_change";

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

/**
 * The front of the user Note in the frozen prompt of a run, and the latest front that the run was
 * told. An older build stored the full block in both, so its run gets one more change note.
 */
export const runUserNoteSchema = z.object({ pinned: z.string(), told: z.string() });

type RunUserNote = z.infer<typeof runUserNoteSchema>;

interface UserNoteUpdate {
  transcript: TranscriptMessage[];
  /** Undefined on a run that an older build started. */
  userNote: RunUserNote | undefined;
}

/** It stands for an empty front, so each change note has a front paragraph to find. */
const NO_STATEMENT = "This version shows no statement.";

/** Blank lines go around each part, so {@link latestChangeHas} compares a whole front. */
const userNoteChange = ({ front, text }: UserNoteGrounding): string =>
  [
    `<${USER_NOTE_CHANGE_TAG}>`,
    "The user Note changed during this run. This version replaces each earlier one, also the one in your instructions. Do not use a statement of an earlier version that is not here, unless a new read of the Notes gives it.",
    ...(front === "" ? [NO_STATEMENT] : []),
    ...(text === "" ? [] : [text]),
    `</${USER_NOTE_CHANGE_TAG}>`,
  ].join("\n\n");

const USER_NOTE_CHANGES = new RegExp(
  `<${USER_NOTE_CHANGE_TAG}>.*?</${USER_NOTE_CHANGE_TAG}>`,
  "gs",
);

/**
 * True when the latest change note in the transcript carries this front. The words of a statement
 * are escaped, so they cannot close the element.
 */
function latestChangeHas(transcript: readonly TranscriptMessage[], front: string): boolean {
  const latest = transcript
    .filter(isSystemNote)
    .flatMap(({ content }) => content.match(USER_NOTE_CHANGES) ?? [])
    .at(-1);

  return latest?.includes(`\n\n${front || NO_STATEMENT}\n\n`) ?? false;
}

/**
 * Tell a run that the front of its user Note changed, before its next model call (owner,
 * 2026-12-30). The frozen prompt stays, so the cache stays. The note goes in one time for each
 * change, and again when a compaction removed it. A change of a hidden statement changes only the
 * count line, so it sends nothing. A run that an older build started has no Note, so it gets no
 * change.
 */
export function withUserNoteChange(
  transcript: TranscriptMessage[],
  note: RunUserNote | undefined,
  current: UserNoteGrounding,
): UserNoteUpdate {
  if (note === undefined) return { transcript, userNote: note };
  const { front } = current;

  const known =
    front === note.told && (front === note.pinned || latestChangeHas(transcript, front));

  if (known) return { transcript, userNote: note };

  return {
    transcript: appendSystemNote(transcript, userNoteChange(current)),
    userNote: { ...note, told: front },
  };
}
