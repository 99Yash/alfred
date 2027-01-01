import type { z } from "zod";
import {
  chatAttachmentCreateArgsSchema,
  chatMessageCreateArgsSchema,
  chatThreadCreateArgsSchema,
  chatThreadDeleteArgsSchema,
  chatThreadRenameArgsSchema,
  chatThreadSetApprovalModeArgsSchema,
  chatThreadSetPinnedArgsSchema,
  factConfirmArgsSchema,
  factRejectArgsSchema,
  type mutatorArgsSchemas,
  policySetDefaultModeArgsSchema,
  policySetIntegrationModeArgsSchema,
  policySetServerToolModeArgsSchema,
  policySetToolModeArgsSchema,
  prefDeleteArgsSchema,
  prefSetArgsSchema,
  todoClearArgsSchema,
  todoCompleteArgsSchema,
  todoCompleteSuggestionArgsSchema,
  todoCreateArgsSchema,
  todoDismissArgsSchema,
  todoEditArgsSchema,
  todoPromoteArgsSchema,
  todoReopenArgsSchema,
  triageTagOverrideArgsSchema,
  instructionForgetArgsSchema,
  noteStatementEditArgsSchema,
  noteStatementForgetArgsSchema,
  noteStatementRejectArgsSchema,
  noteStatementSetPinnedArgsSchema,
  workflowUpdateArgsSchema,
  type MutatorName,
} from "@alfred/sync";
import {
  chatAttachmentCreate,
  chatMessageCreate,
  chatThreadCreate,
  chatThreadDelete,
  chatThreadRename,
  chatThreadSetApprovalMode,
  chatThreadSetPinned,
} from "./chat";
import { factConfirm, factReject } from "./facts";
import type { RegisteredServerMutator } from "./mutator";
import {
  policySetDefaultMode,
  policySetIntegrationMode,
  policySetServerToolMode,
  policySetToolMode,
} from "./action-policies";
import { prefDelete, prefSet } from "./preferences";
import {
  todoClear,
  todoComplete,
  todoCompleteSuggestion,
  todoCreate,
  todoDismiss,
  todoEdit,
  todoPromote,
  todoReopen,
} from "./todos";
import { triageTagOverride } from "./triage-tags";
import { instructionForget } from "./instructions";
import {
  noteStatementEdit,
  noteStatementForget,
  noteStatementReject,
  noteStatementSetPinned,
} from "./notes";
import { workflowUpdate } from "./workflows";

export type { MutatorFollowUp, MutatorResult } from "./mutator";

/**
 * The push registry. The mapped type makes a missing, extra or drifted mutator a
 * compile error, and keeps schema and runner correlated so push needs no cast.
 */
export type ServerMutatorsRegistry = {
  [N in MutatorName]: RegisteredServerMutator<z.output<(typeof mutatorArgsSchemas)[N]>>;
};

export const serverMutators: ServerMutatorsRegistry = {
  factConfirm: { args: factConfirmArgsSchema, run: factConfirm },
  factReject: { args: factRejectArgsSchema, run: factReject },
  prefSet: { args: prefSetArgsSchema, run: prefSet },
  prefDelete: { args: prefDeleteArgsSchema, run: prefDelete },
  // The policy gate runs server-side, so a pull alone does not refresh it (ADR-0034 amendment).
  policySetIntegrationMode: {
    args: policySetIntegrationModeArgsSchema,
    run: policySetIntegrationMode,
    followUp: () => [{ kind: "bustPolicyCache" }],
  },
  policySetDefaultMode: {
    args: policySetDefaultModeArgsSchema,
    run: policySetDefaultMode,
    followUp: () => [{ kind: "bustPolicyCache" }],
  },
  policySetToolMode: {
    args: policySetToolModeArgsSchema,
    run: policySetToolMode,
    followUp: () => [{ kind: "bustPolicyCache" }],
  },
  policySetServerToolMode: {
    args: policySetServerToolModeArgsSchema,
    run: policySetServerToolMode,
    followUp: () => [{ kind: "bustPolicyCache" }],
  },
  workflowUpdate: { args: workflowUpdateArgsSchema, run: workflowUpdate },
  todoCreate: { args: todoCreateArgsSchema, run: todoCreate },
  todoComplete: { args: todoCompleteArgsSchema, run: todoComplete },
  todoCompleteSuggestion: {
    args: todoCompleteSuggestionArgsSchema,
    run: todoCompleteSuggestion,
  },
  todoReopen: { args: todoReopenArgsSchema, run: todoReopen },
  todoPromote: { args: todoPromoteArgsSchema, run: todoPromote },
  todoDismiss: { args: todoDismissArgsSchema, run: todoDismiss },
  todoClear: { args: todoClearArgsSchema, run: todoClear },
  todoEdit: { args: todoEditArgsSchema, run: todoEdit },
  chatThreadCreate: { args: chatThreadCreateArgsSchema, run: chatThreadCreate },
  chatMessageCreate: { args: chatMessageCreateArgsSchema, run: chatMessageCreate },
  chatAttachmentCreate: {
    args: chatAttachmentCreateArgsSchema,
    run: chatAttachmentCreate,
  },
  chatThreadRename: { args: chatThreadRenameArgsSchema, run: chatThreadRename },
  chatThreadSetPinned: {
    args: chatThreadSetPinnedArgsSchema,
    run: chatThreadSetPinned,
  },
  chatThreadSetApprovalMode: {
    args: chatThreadSetApprovalModeArgsSchema,
    run: chatThreadSetApprovalMode,
    followUp: (_userId, args) => (args.mode === "full" ? [] : [{ kind: "bustPolicyCache" }]),
  },
  // A soft delete keeps the attachment objects (journal.md section 3), so no bucket cleanup. The
  // mutator returns its after-commit work, because only its transaction knows which runs it cancelled.
  chatThreadDelete: { args: chatThreadDeleteArgsSchema, run: chatThreadDelete },
  triageTagOverride: {
    args: triageTagOverrideArgsSchema,
    run: triageTagOverride,
    followUp: (_userId, args) => [{ kind: "relabelThread", sourceThreadId: args.threadId }],
  },
  instructionForget: { args: instructionForgetArgsSchema, run: instructionForget },
  noteStatementEdit: { args: noteStatementEditArgsSchema, run: noteStatementEdit },
  noteStatementForget: { args: noteStatementForgetArgsSchema, run: noteStatementForget },
  noteStatementReject: { args: noteStatementRejectArgsSchema, run: noteStatementReject },
  noteStatementSetPinned: { args: noteStatementSetPinnedArgsSchema, run: noteStatementSetPinned },
};
