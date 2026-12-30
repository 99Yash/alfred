/**
 * The cursor of a full read of one Note (`alfred.notes.get`). It names the Note version, so a page
 * never continues in a different version. The offset is the count of the statements on the pages
 * before. So each page can have its own size.
 */
interface NoteCursor {
  version: string;
  offset: number;
}

const NOTE_CURSOR = /^(?<version>notev_[0-9a-z]{12})\.(?<offset>\d{1,6})$/;

export const formatNoteCursor = ({ version, offset }: NoteCursor): string => `${version}.${offset}`;

/** `null` for a text that {@link formatNoteCursor} does not make. */
export function parseNoteCursor(raw: string): NoteCursor | null {
  const { version, offset } = NOTE_CURSOR.exec(raw)?.groups ?? {};

  return version === undefined || offset === undefined ? null : { version, offset: Number(offset) };
}
