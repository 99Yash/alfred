/**
 * The cursor of `alfred.things.list`: the place of the last thing on the page before, in the order
 * newest first, then the id. The instant keeps the microseconds of Postgres, so the compare is exact.
 * It is null for a thing with no time, which comes last.
 */
export interface ThingCursor {
  at: string | null;
  id: string;
}

const THING_CURSOR = /^(?<at>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z|none)\.(?<id>\S{1,300})$/;

export const formatThingCursor = ({ at, id }: ThingCursor): string => `${at ?? "none"}.${id}`;

/** `null` for a text that {@link formatThingCursor} does not make. */
export function parseThingCursor(raw: string): ThingCursor | null {
  const { at, id } = THING_CURSOR.exec(raw)?.groups ?? {};

  if (at === undefined || id === undefined) return null;

  if (at === "none") return { at: null, id };

  return Number.isNaN(Date.parse(at)) ? null : { at, id };
}
