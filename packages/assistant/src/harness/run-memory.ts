import { untrustedText } from "@alfred/ai";
import { escapeMarkupAttribute } from "@alfred/contracts";

/**
 * Run memory (docs/theory/harness.md section 3.5): what earlier runs of one workflow delivered or
 * saw. It records facts about the runs, not judgments about the owner, so principle 5 does not
 * apply to it. The store, its write in the delivery transaction, and the clear action come with
 * the harness module. This file holds the shape that the run reads.
 */

/** One item that an earlier run delivered. */
export interface SeenItem {
  /** The source's stable key for the item, for example a feed entry id or a repo#number. */
  key: string;
  /** `YYYY-MM-DD`, the local day of the run that delivered it. */
  deliveredOn: string;
  /**
   * What the run said about the item, in one line. A later run compares the source with it. A
   * model wrote it after it read the source, so it goes in an untrusted element.
   */
  said: string;
}

export interface RunMemory {
  seen: readonly SeenItem[];
}

const RUN_MEMORY_RULE =
  "Earlier runs of this workflow already delivered these items. Do not mention a seen item again, also when the source returns it with a new id or a new headline. If the source shows a new fact about a seen item, report only the new fact, and say that it is an update. If nothing is new, say so in one line.";

/** The `<run_memory>` block inside the gather pack. Undefined when no earlier run delivered anything. */
export function renderRunMemory(memory: RunMemory): string | undefined {
  if (memory.seen.length === 0) return undefined;

  const seen = memory.seen.map(
    (item) =>
      `<seen key="${escapeMarkupAttribute(item.key)}" delivered="${escapeMarkupAttribute(item.deliveredOn)}">${untrustedText({ source: "model", field: "said" }, item.said)}</seen>`,
  );

  return ["<run_memory>", RUN_MEMORY_RULE, ...seen, "</run_memory>"].join("\n");
}
