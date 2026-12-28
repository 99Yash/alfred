export interface DiffLine {
  /** Its position in the two texts, so it is unique in one diff. */
  id: string;
  kind: "same" | "added" | "removed";
  text: string;
}

/**
 * Line diff by longest common subsequence. The table has one cell for each pair of lines, which is
 * small here: a skill body is at most a few hundred lines.
 */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");

  // common[i][j]: the length of the longest common subsequence of a[i..] and b[j..].
  const common = Array.from({ length: a.length + 1 }, () =>
    Array.from({ length: b.length + 1 }, () => 0),
  );

  const at = (i: number, j: number) => common[i]?.[j] ?? 0;

  for (let i = a.length - 1; i >= 0; i--) {
    const row = common[i];

    if (!row) continue;

    for (let j = b.length - 1; j >= 0; j--) {
      row[j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }

  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;

  while (i < a.length || j < b.length) {
    const removed = a[i];
    const added = b[j];
    const id = `${i}:${j}`;

    if (removed !== undefined && removed === added) {
      lines.push({ id, kind: "same", text: removed });
      i++;
      j++;
    } else if (removed !== undefined && (added === undefined || at(i + 1, j) >= at(i, j + 1))) {
      lines.push({ id, kind: "removed", text: removed });
      i++;
    } else if (added !== undefined) {
      lines.push({ id, kind: "added", text: added });
      j++;
    }
  }

  return lines;
}
