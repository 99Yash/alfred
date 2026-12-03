/**
 * The harness (docs/theory/harness.md): what every run sees, remembers, may change, and when it
 * starts. Today it holds the model judgments of the eval gate (section 1) as pure functions, so the
 * evals grade the same prompts that the harness build wires. The Effect services come in step 3 of
 * section 11.
 */

export {
  buildGatherSelectionPrompt,
  checkGatherSelection,
  gatherSelectionSchema,
  renderGatherPack,
  type GatherCheck,
  type GatherJob,
  type GatherRefusal,
  type HarnessPrompt,
  type PackItem,
  type RecallItem,
} from "./gather";

export { type RunMemory, type SeenItem } from "./run-memory";

export { buildCompletenessCheckPrompt, completenessVerdictSchema } from "./completeness-check";

export { buildChangeGatePrompt, changeGateVerdictSchema } from "./change-gate";
