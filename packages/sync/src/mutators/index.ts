import type { ZodType } from "zod";
import {
  factConfirmArgsSchema,
  factConfirmClient,
  factRejectArgsSchema,
  factRejectClient,
} from "./facts";
import { prefDeleteArgsSchema, prefDeleteClient, prefSetArgsSchema, prefSetClient } from "./prefs";
import {
  policySetDefaultModeArgsSchema,
  policySetDefaultModeClient,
  policySetIntegrationModeArgsSchema,
  policySetIntegrationModeClient,
  policySetServerToolModeArgsSchema,
  policySetServerToolModeClient,
  policySetToolModeArgsSchema,
  policySetToolModeClient,
} from "./policy";
import { workflowUpdateArgsSchema, workflowUpdateClient } from "./workflows";
import {
  todoClearArgsSchema,
  todoClearClient,
  todoCompleteArgsSchema,
  todoCompleteClient,
  todoCompleteSuggestionArgsSchema,
  todoCompleteSuggestionClient,
  todoCreateArgsSchema,
  todoCreateClient,
  todoDismissArgsSchema,
  todoDismissClient,
  todoEditArgsSchema,
  todoEditClient,
  todoPromoteArgsSchema,
  todoPromoteClient,
  todoReopenArgsSchema,
  todoReopenClient,
} from "./todos";
import {
  chatAttachmentCreateArgsSchema,
  chatAttachmentCreateClient,
  chatMessageCreateArgsSchema,
  chatMessageCreateClient,
  chatThreadCreateArgsSchema,
  chatThreadCreateClient,
  chatThreadDeleteArgsSchema,
  chatThreadDeleteClient,
  chatThreadRenameArgsSchema,
  chatThreadRenameClient,
  chatThreadSetApprovalModeArgsSchema,
  chatThreadSetApprovalModeClient,
  chatThreadSetPinnedArgsSchema,
  chatThreadSetPinnedClient,
} from "./chat";
import { triageTagOverrideArgsSchema, triageTagOverrideClient } from "./triage-tags";
import { instructionForgetArgsSchema, instructionForgetClient } from "./instructions";
import {
  noteStatementEditArgsSchema,
  noteStatementEditClient,
  noteStatementForgetArgsSchema,
  noteStatementForgetClient,
  noteStatementRejectArgsSchema,
  noteStatementRejectClient,
  noteStatementSetPinnedArgsSchema,
  noteStatementSetPinnedClient,
} from "./notes";

export {
  factConfirmArgsSchema,
  type FactConfirmArgs,
  factRejectArgsSchema,
  type FactRejectArgs,
} from "./facts";

export {
  NOTE_STATEMENT_TEXT_MAX,
  noteStatementEditArgsSchema,
  type NoteStatementEditArgs,
  noteStatementForgetArgsSchema,
  type NoteStatementForgetArgs,
  noteStatementRejectArgsSchema,
  type NoteStatementRejectArgs,
  noteStatementSetPinnedArgsSchema,
  type NoteStatementSetPinnedArgs,
  type PinFit,
  pinFit,
} from "./notes";

export {
  prefSetArgsSchema,
  type PrefSetArgs,
  prefDeleteArgsSchema,
  type PrefDeleteArgs,
} from "./prefs";

export {
  policySetIntegrationModeArgsSchema,
  type PolicySetIntegrationModeArgs,
  policySetToolModeArgsSchema,
  type PolicySetToolModeArgs,
  policySetServerToolModeArgsSchema,
  type PolicySetServerToolModeArgs,
  policySetDefaultModeArgsSchema,
  type PolicySetDefaultModeArgs,
} from "./policy";

export {
  isLikelyValidWorkflowCron,
  workflowUpdateArgsSchema,
  type WorkflowUpdateArgs,
} from "./workflows";

export {
  todoCreateArgsSchema,
  type TodoCreateArgs,
  todoCompleteArgsSchema,
  type TodoCompleteArgs,
  todoReopenArgsSchema,
  type TodoReopenArgs,
  todoPromoteArgsSchema,
  type TodoPromoteArgs,
  todoDismissArgsSchema,
  type TodoDismissArgs,
  todoClearArgsSchema,
  type TodoClearArgs,
  todoCompleteSuggestionArgsSchema,
  type TodoCompleteSuggestionArgs,
  todoEditArgsSchema,
  type TodoEditArgs,
  todoCompleteClient,
  todoReopenClient,
  todoCompleteSuggestionClient,
  todoPromoteClient,
  todoDismissClient,
  todoClearClient,
} from "./todos";

export {
  chatThreadCreateArgsSchema,
  type ChatThreadCreateArgs,
  chatMessageCreateArgsSchema,
  type ChatMessageCreateArgs,
  chatThreadRenameArgsSchema,
  type ChatThreadRenameArgs,
  chatThreadSetPinnedArgsSchema,
  type ChatThreadSetPinnedArgs,
  chatThreadSetApprovalModeArgsSchema,
  type ChatThreadSetApprovalModeArgs,
  type ChatApprovalMode,
  chatThreadDeleteArgsSchema,
  type ChatThreadDeleteArgs,
  chatAttachmentCreateArgsSchema,
  type ChatAttachmentCreateArgs,
  toSyncedChatAttachment,
  toSyncedUserMessage,
} from "./chat";

export {
  triageTagOverrideArgsSchema,
  type TriageTagOverrideArgs,
  triageTagOverrideClient,
} from "./triage-tags";

export {
  instructionForgetArgsSchema,
  type InstructionForgetArgs,
  instructionForgetClient,
} from "./instructions";

/** Client mutators by Replicache name. The server map uses the same names. */
export const clientMutators = {
  factConfirm: factConfirmClient,
  factReject: factRejectClient,
  prefSet: prefSetClient,
  prefDelete: prefDeleteClient,
  policySetIntegrationMode: policySetIntegrationModeClient,
  policySetDefaultMode: policySetDefaultModeClient,
  policySetToolMode: policySetToolModeClient,
  policySetServerToolMode: policySetServerToolModeClient,
  workflowUpdate: workflowUpdateClient,
  todoCreate: todoCreateClient,
  todoComplete: todoCompleteClient,
  todoCompleteSuggestion: todoCompleteSuggestionClient,
  todoReopen: todoReopenClient,
  todoPromote: todoPromoteClient,
  todoDismiss: todoDismissClient,
  todoClear: todoClearClient,
  todoEdit: todoEditClient,
  chatThreadCreate: chatThreadCreateClient,
  chatMessageCreate: chatMessageCreateClient,
  chatAttachmentCreate: chatAttachmentCreateClient,
  chatThreadRename: chatThreadRenameClient,
  chatThreadSetPinned: chatThreadSetPinnedClient,
  chatThreadSetApprovalMode: chatThreadSetApprovalModeClient,
  chatThreadDelete: chatThreadDeleteClient,
  triageTagOverride: triageTagOverrideClient,
  instructionForget: instructionForgetClient,
  noteStatementEdit: noteStatementEditClient,
  noteStatementForget: noteStatementForgetClient,
  noteStatementReject: noteStatementRejectClient,
  noteStatementSetPinned: noteStatementSetPinnedClient,
};

export type ClientMutators = typeof clientMutators;

export type MutatorName = keyof ClientMutators;

/** Push arg schemas. `satisfies` makes a missing, extra, or mismatched schema a compile error. */
export const mutatorArgsSchemas = {
  factConfirm: factConfirmArgsSchema,
  factReject: factRejectArgsSchema,
  prefSet: prefSetArgsSchema,
  prefDelete: prefDeleteArgsSchema,
  policySetIntegrationMode: policySetIntegrationModeArgsSchema,
  policySetDefaultMode: policySetDefaultModeArgsSchema,
  policySetToolMode: policySetToolModeArgsSchema,
  policySetServerToolMode: policySetServerToolModeArgsSchema,
  workflowUpdate: workflowUpdateArgsSchema,
  todoCreate: todoCreateArgsSchema,
  todoComplete: todoCompleteArgsSchema,
  todoCompleteSuggestion: todoCompleteSuggestionArgsSchema,
  todoReopen: todoReopenArgsSchema,
  todoPromote: todoPromoteArgsSchema,
  todoDismiss: todoDismissArgsSchema,
  todoClear: todoClearArgsSchema,
  todoEdit: todoEditArgsSchema,
  chatThreadCreate: chatThreadCreateArgsSchema,
  chatMessageCreate: chatMessageCreateArgsSchema,
  chatAttachmentCreate: chatAttachmentCreateArgsSchema,
  chatThreadRename: chatThreadRenameArgsSchema,
  chatThreadSetPinned: chatThreadSetPinnedArgsSchema,
  chatThreadSetApprovalMode: chatThreadSetApprovalModeArgsSchema,
  chatThreadDelete: chatThreadDeleteArgsSchema,
  triageTagOverride: triageTagOverrideArgsSchema,
  instructionForget: instructionForgetArgsSchema,
  noteStatementEdit: noteStatementEditArgsSchema,
  noteStatementForget: noteStatementForgetArgsSchema,
  noteStatementReject: noteStatementRejectArgsSchema,
  noteStatementSetPinned: noteStatementSetPinnedArgsSchema,
} satisfies {
  [N in MutatorName]: ZodType<Parameters<ClientMutators[N]>[1]>;
};
