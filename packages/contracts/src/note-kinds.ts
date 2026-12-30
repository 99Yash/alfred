/**
 * The closed lists of the Note header that a tool input names. They are apart from `./notes`,
 * because the root entry exports the tool schemas and `./notes` reads the Public Suffix List.
 */

export const NOTE_SUBJECTS = ["user", "thing", "matter"] as const;

export type NoteSubject = (typeof NOTE_SUBJECTS)[number];

export const MATTER_STATUSES = ["open", "closed"] as const;

export type MatterStatus = (typeof MATTER_STATUSES)[number];
