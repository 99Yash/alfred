// The rules behind `pnpm check:context-charter`: the header of CONTEXT.md states a
// charter, and these functions find the entries that break it.
//
// The charter: an entry is the single home of a term. It holds the definition and
// the non-obvious reason. It does not restate implementation, build order, or
// history. An audit found that about 69% of the entries broke it. One cleanup pass
// fixed many of them, but nothing stopped the entries from growing again.
//
// The file grammar that the parser reads:
//   - The text before the first `## ` heading is the header. The charter lives
//     there, so no rule reads it.
//   - A `## ` heading opens a section. The heading and the text before the first
//     entry are one unit, named `§ <heading>`.
//   - An entry is a paragraph that starts with a bold lead whose text ends in a
//     period: `**Term.**`. It continues to the next entry, heading, or `---`.
//     Its lists, `_Avoid_:` lines, and later paragraphs belong to it.
//   - A parenthetical in the lead is a label: `(deferred)`, `(designed, not
//     built)`, `(superseded)`, `(retired, ...)`. A section is "not built" when its
//     heading says "designed, not built" or it has the banner
//     `> **Designed, not built.**`.
//
// Each rule was chosen so that a false positive is rare:
//   - size: an entry over ENTRY_BYTE_LIMIT bytes. A long entry is the sign of
//     restated implementation, and bytes need no judgment.
//   - history: an ISO date, an issue or PR number, a milestone id, a zero-padded
//     ticket id, or a "slice N" / "phase N" build step. Code spans and link
//     targets are removed first. `ADR-0123` and an ADR item such as `ADR-0048 #5`
//     are allowed, because the ADR is where history lives.
//   - not-built label: a unit labelled not built that introduces at least
//     MIN_INTRODUCED_SYMBOLS code-shaped names, each of which occurs in the source
//     under `packages/` or `apps/`. "Introduced" means that no unlabelled unit
//     names it, so a design that reuses an existing table is not read as built.
//   - tombstone: a superseded or retired entry whose words occur in no tracked
//     file outside CONTEXT.md and the ADRs. A tombstone helps a reader who meets
//     the old word. When nothing uses the word, the tombstone has no reader.
//
// The rules live here so fixtures can drive them; `check-context-charter.mjs` is
// the consumer that holds the baselines, and `context-charter.selftest.mjs` runs
// the fixtures.

/** The byte budget of one unit. See the measurement in check-context-charter.mjs. */
export const ENTRY_BYTE_LIMIT = 1000;

/** A "not built" unit must introduce this many names before all of them resolving proves it is built. */
export const MIN_INTRODUCED_SYMBOLS = 2;

/** `**Term.**` at the start of a paragraph. The lead text must end in a period. */
const ENTRY_LEAD = /^\*\*(.+?)\*\*(?=\s|$)/;

const HEADING = /^#{1,6} (.*)$/;

const DESIGN_BANNER = /^>\s*\*\*Designed, not built\.\*\*/;

/** A parenthetical that ends in "deferred" or "designed, not built". */
const NOT_BUILT_LABEL = /\((?:[^()]*,\s*)?(?:deferred|designed, not built)\)/i;

/** A parenthetical that opens with "superseded" or "retired". */
const TOMBSTONE_LABEL = /\((?:superseded|retired)\b[^()]*\)/i;

/**
 * The history and build-order markers. Each pattern names what it catches.
 *
 * @type {ReadonlyArray<{ what: string, pattern: RegExp }>}
 */
export const HISTORY_MARKERS = [
  { what: "a date", pattern: /\b20\d\d-(?:0[1-9]|1[0-2])(?:-[0-3]\d)?\b/g },
  { what: "an issue or PR number", pattern: /(?<![\w&/]|ADR-\d{4} )#\d+\b/g },
  { what: "a milestone id", pattern: /\bm\d{1,2}[a-e]?\b/g },
  { what: "a ticket id", pattern: /\b(?!ADR-)[A-Z]{3,}-0\d\d\b/g },
  { what: "a build slice or phase", pattern: /\b(?:slice|phase) \d+[a-z]?\b/gi },
];

/**
 * @typedef {object} Unit
 * @property {string}  term    The lead text without its period, or `§ <heading>`.
 * @property {"entry" | "section"} kind
 * @property {number}  line    The 1-based line of the lead or the heading.
 * @property {string}  body    The full text of the unit, trailing blank lines removed.
 * @property {number}  bytes   The UTF-8 size of `body`.
 * @property {boolean} notBuilt  The unit or its section is labelled not built.
 */

/**
 * Split CONTEXT.md into units. A failure here means the grammar changed, so the
 * other rules would read the wrong text.
 *
 * @param {string} text
 * @returns {{ units: Unit[], failures: string[] }}
 */
export function parseGlossary(text) {
  /** @type {Unit[]} */
  const units = [];
  /** @type {{ term: string, kind: "entry" | "section", line: number, lines: string[], notBuilt: boolean } | null} */
  let current = null;
  let sectionNotBuilt = false;
  let inHeader = true;

  const close = () => {
    if (!current) return;
    const body = current.lines.join("\n").trimEnd();

    units.push({
      term: current.term,
      kind: current.kind,
      line: current.line,
      body,
      bytes: Buffer.byteLength(body),
      notBuilt: current.notBuilt,
    });
    current = null;
  };

  const lines = text.split("\n");

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const heading = HEADING.exec(line);

    if (heading) {
      close();

      if (line.startsWith("# ")) continue;
      inHeader = false;
      sectionNotBuilt = /designed, not built/i.test(heading[1]);
      current = {
        term: `§ ${heading[1]}`,
        kind: "section",
        line: index + 1,
        lines: [line],
        notBuilt: sectionNotBuilt,
      };
      continue;
    }

    if (inHeader) continue;

    if (line === "---") {
      close();
      continue;
    }

    if (DESIGN_BANNER.test(line)) {
      sectionNotBuilt = true;

      if (current?.kind === "section") current.notBuilt = true;
    }

    const opensParagraph = index === 0 || lines[index - 1].trim() === "";
    const lead = opensParagraph ? ENTRY_LEAD.exec(line) : null;

    if (lead && lead[1].endsWith(".")) {
      close();
      const term = lead[1].slice(0, -1);

      current = {
        term,
        kind: "entry",
        line: index + 1,
        lines: [line],
        notBuilt: sectionNotBuilt || NOT_BUILT_LABEL.test(term),
      };
      continue;
    }

    current?.lines.push(line);
  }

  close();

  const failures = [];
  const seen = new Map();

  for (const unit of units) {
    const first = seen.get(unit.term);

    if (first !== undefined) {
      failures.push(
        `line ${unit.line}: the term "${unit.term}" is also at line ${first}. A term has one home: merge the two entries.`,
      );
    } else seen.set(unit.term, unit.line);
  }

  if (!units.some((unit) => unit.kind === "entry")) {
    failures.push(
      "the parser found no `**Term.**` entry. If the entry grammar changed, change parseGlossary in scripts/context-charter.mjs to match it.",
    );
  }

  return { units, failures };
}

/** The prose of a unit: code spans and link targets removed, because they are names, not claims. */
function prose(body) {
  return body.replace(/`[^`\n]*`/g, "``").replace(/\]\([^)\s]*\)/g, "]()");
}

/**
 * The distinct history and build-order markers in a unit, in order of first use.
 *
 * @param {string} body
 * @returns {string[]}
 */
export function historyMarkers(body) {
  const text = prose(body);
  /** @type {Array<{ at: number, marker: string }>} */
  const hits = [];

  for (const { pattern } of HISTORY_MARKERS) {
    for (const match of text.matchAll(pattern)) hits.push({ at: match.index, marker: match[0] });
  }

  return [...new Set(hits.toSorted((a, b) => a.at - b.at).map((hit) => hit.marker))];
}

/** The same "code-shaped" test as check-doc-symbols.mjs: an internal capital or an underscore. */
function isCodeShaped(token) {
  if (token.length < 5 || token.includes(".")) return false;

  if (token.startsWith("_") || token.endsWith("_")) return false;

  return /[a-z][A-Z]/.test(token) || token.includes("_");
}

/** The code-shaped names inside the code spans of a unit. */
export function codeSymbols(body) {
  const symbols = new Set();

  for (const span of body.matchAll(/`([^`\n]+)`/g)) {
    for (const token of span[1].matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
      if (isCodeShaped(token[0])) symbols.add(token[0]);
    }
  }

  return symbols;
}

/**
 * The units labelled not built whose introduced names all exist in the code.
 *
 * @param {Unit[]} units
 * @param {Set<string>} defined  Every identifier token in the source under packages/ and apps/.
 * @returns {Array<{ unit: Unit, symbols: string[] }>}
 */
export function builtButLabelledNotBuilt(units, defined) {
  const namedByBuiltUnits = new Set(
    units.filter((unit) => !unit.notBuilt).flatMap((unit) => [...codeSymbols(unit.body)]),
  );

  return units.flatMap((unit) => {
    if (!unit.notBuilt) return [];
    const introduced = [...codeSymbols(unit.body)].filter((name) => !namedByBuiltUnits.has(name));

    if (introduced.length < MIN_INTRODUCED_SYMBOLS) return [];

    return introduced.every((name) => defined.has(name)) ? [{ unit, symbols: introduced }] : [];
  });
}

/**
 * The words a tombstone keeps: its lead without parentheticals and code ticks,
 * split on commas and slashes.
 *
 * @param {string} term
 * @returns {string[]}
 */
export function tombstoneWords(term) {
  return term
    .replace(/\([^()]*\)/g, "")
    .replaceAll("`", "")
    .split(/,|\s\/\s/)
    .map((word) => word.trim())
    .filter(Boolean);
}

/**
 * A loose matcher for a word: case-insensitive, any separator or none between its
 * parts, so `Check job` also finds `checkJob`, `check_job`, and `check jobs`.
 * Loose on purpose: a miss here deletes a tombstone that is still in use.
 */
function wordMatcher(word) {
  const parts = word.split(/[\s-]+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

  return new RegExp(parts.join("[\\s_-]?"), "i");
}

/**
 * The tombstones whose words no file of the corpus uses.
 *
 * @param {Unit[]} units
 * @param {ReadonlyArray<string>} corpus  The text of each tracked file outside CONTEXT.md and the ADRs.
 * @returns {Array<{ unit: Unit, words: string[] }>}
 */
export function deadTombstones(units, corpus) {
  return units.flatMap((unit) => {
    if (unit.kind !== "entry" || !TOMBSTONE_LABEL.test(unit.term)) return [];

    const words = tombstoneWords(unit.term);

    const used = words.some((word) => {
      const matcher = wordMatcher(word);

      return corpus.some((text) => matcher.test(text));
    });

    return used ? [] : [{ unit, words }];
  });
}

/**
 * @typedef {object} Baselines
 * @property {ReadonlyMap<string, number>}   oversize    term → the byte ceiling it may not pass.
 * @property {ReadonlyMap<string, string[]>} history     term → the markers it may still carry.
 * @property {ReadonlySet<string>}           tombstones  terms of dead tombstones.
 */

/**
 * Every charter failure of CONTEXT.md, after the baselines.
 *
 * @param {{ text: string, defined: Set<string>, corpus: ReadonlyArray<string>, baselines: Baselines }} input
 * @returns {{ failures: string[], units: Unit[] }}
 */
export function charterFailures({ text, defined, corpus, baselines }) {
  const { units, failures } = parseGlossary(text);
  const byTerm = new Map(units.map((unit) => [unit.term, unit]));
  const at = (unit) => `CONTEXT.md:${unit.line} "${unit.term}"`;

  for (const unit of units) {
    const ceiling = baselines.oversize.get(unit.term);

    if (ceiling === undefined && unit.bytes > ENTRY_BYTE_LIMIT) {
      failures.push(
        `${at(unit)} is ${unit.bytes} bytes, over ENTRY_BYTE_LIMIT (${ENTRY_BYTE_LIMIT}). Keep the definition and the non-obvious reason. Move implementation detail to the code, history to the ADR, and build order to the plan.`,
      );
    } else if (ceiling !== undefined && unit.bytes > ceiling) {
      failures.push(
        `${at(unit)} is ${unit.bytes} bytes, over its OVERSIZE_BASELINE ceiling (${ceiling}). A baselined entry may only get shorter: cut it.`,
      );
    } else if (ceiling !== undefined && unit.bytes <= ENTRY_BYTE_LIMIT) {
      failures.push(
        `${at(unit)} is ${unit.bytes} bytes, inside ENTRY_BYTE_LIMIT now. Delete its row from OVERSIZE_BASELINE.`,
      );
    }

    const markers = historyMarkers(unit.body);
    const allowed = baselines.history.get(unit.term) ?? [];
    const added = markers.filter((marker) => !allowed.includes(marker));
    const gone = allowed.filter((marker) => !markers.includes(marker));

    if (added.length > 0) {
      failures.push(
        `${at(unit)} carries a history or build-order marker: ${added.map((m) => `"${m}"`).join(", ")}. Delete it. History lives in the ADR (cite it as ADR-NNNN), and build order lives in the plan.`,
      );
    }

    if (gone.length > 0) {
      failures.push(
        `${at(unit)} no longer carries ${gone.map((m) => `"${m}"`).join(", ")}. Delete the marker from its HISTORY_BASELINE row (delete the row when it is empty).`,
      );
    }
  }

  for (const { unit, symbols } of builtButLabelledNotBuilt(units, defined)) {
    failures.push(
      `${at(unit)} is labelled not built, but each name it introduces exists under packages/ or apps/: ${symbols.map((s) => `\`${s}\``).join(", ")}. Remove the label (or move the entry out of the not-built section), then check the text against the code.`,
    );
  }

  const dead = new Set();

  for (const { unit, words } of deadTombstones(units, corpus)) {
    dead.add(unit.term);

    if (baselines.tombstones.has(unit.term)) continue;
    failures.push(
      `${at(unit)} is a tombstone, but no tracked file outside CONTEXT.md and the ADRs uses ${words.map((w) => `"${w}"`).join(" or ")}. Delete the entry: the ADR keeps the history.`,
    );
  }

  for (const term of baselines.tombstones) {
    if (byTerm.has(term) && !dead.has(term)) {
      failures.push(
        `CONTEXT.md "${term}" is a tombstone in use again, or no longer a tombstone. Delete its row from TOMBSTONE_BASELINE.`,
      );
    }
  }

  /** @type {Array<{ name: string, terms: Iterable<string> }>} */
  const rows = [
    { name: "OVERSIZE_BASELINE", terms: baselines.oversize.keys() },
    { name: "HISTORY_BASELINE", terms: baselines.history.keys() },
    { name: "TOMBSTONE_BASELINE", terms: baselines.tombstones },
  ];

  for (const { name, terms } of rows) {
    for (const term of terms) {
      if (!byTerm.has(term)) {
        failures.push(
          `${name} names "${term}", but CONTEXT.md has no unit with that term. Delete the row. If you renamed the entry, rename the row too.`,
        );
      }
    }
  }

  return { failures, units };
}
