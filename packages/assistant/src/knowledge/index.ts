/**
 * `knowledge`: the one door to Alfred's knowledge substrate.
 *
 * Observe (ADR-0067): `insertObservation` is the hard write gate. Consumers read
 * through `userModelReader`, never raw `WHERE projection_version = active`.
 * The chat extractor (`./extractor`) writes nothing durable.
 */
export { requireEntityIdNamespace } from "./namespace";

export { EVIDENCE_MAP_GROUNDING } from "./evidence-map";

export {
  appendObservationFamilyMember,
  readObservationFamilyHeads,
  type AppendObservationFamilyMemberResult,
} from "@alfred/assistant/observations";

export {
  reduceGmailDocument,
  UNKNOWN_ACCOUNT_FAMILY_KEY_PART,
  type GmailDocumentForReduction,
  type GmailReductionIssue,
  type GmailReductionResult,
} from "./gmail-reducer";

// The one door to a completed Gmail projection run. The run primitives (`./projection`) and the
// kind and edge folds stay private, so no caller writes a partial run.
export {
  foldGmailProjectionRun,
  type FoldGmailProjectionRunArgs,
  type FoldGmailProjectionRunResult,
} from "./gmail-projection-run";

export {
  recordOrgAffiliationOnCredentialUpsert,
  recordOrgAffiliationOnDisconnect,
  retryOnObservationChainConflict,
  type BuildOrgAffiliationSkipReason,
  type CredentialForAffiliation,
  type RecordOrgAffiliationOnCredentialUpsertResult,
  type RecordOrgAffiliationResult,
} from "./affiliation";

export { userModelReader, type ActiveEntityProfile } from "./reader";

export { refoldActiveGmailKindProjection } from "./refold";

export {
  type ThreadTranscript,
  type ThreadTurn,
  buildThreadTranscript,
  CHAT_EXTRACTION_PROMPTS,
  extractPropositionsFromThread,
  renderThreadTranscript,
  selectThreadTurns,
} from "./extractor";

export { documentText } from "./extraction";

/**
 * ── recall · contextFor · applyCorrection ───────────────────────────────────
 * These groupings are documentary; nothing stops a "recall" export from writing.
 *
 * This barrel is curated: callers outside the module get only what they need.
 * `internal.ts` is the tooling door for `apps/server` scripts, fenced by an
 * `.oxlintrc.json` rule. The `package.json` `exports` map decides which files are
 * reachable at all, and a listed subpath bypasses this barrel.
 */
export {
  recallActiveByKey,
  recallLatestByKey,
  listFactsByStatus,
  getSupersessionChain,
  proposeFact,
  confirmFact,
  rejectFact,
  holdFactWrites,
  type FactRow,
  type ProposeFactArgs,
  FACT_STATUSES,
  factStatusSchema,
  claimProducer,
  type FactStatus,
} from "./facts";

export { findUserWordsInThread, readUserTurnOfRun, userApprovedStaging } from "./claim-evidence";

// The claims that the user said or confirmed, as Notes (ADR-0137). The seed script calls it.
export { planClaimNotes, type ClaimNotesPlan, type DisposedClaim } from "./claim-notes";

// What a confirm of a claim does to Settings. The sync gives the reason of a confirm that cannot work.
export { readClaimSettings } from "./claim-settings";

export { writeNoteVersions } from "./note-versions";

export {
  findNotes,
  getNote,
  listNotes,
  readConfirmedLines,
  readPageNotes,
  readUserNoteGrounding,
} from "./note-reads";

export { getThing, listThings, matchThings, thingKinds } from "./thing-reads";

// The acts of the user on a statement, from the memory page.
export {
  editNoteStatement,
  forgetNoteStatement,
  rejectNoteStatement,
  setNoteStatementPinned,
  type StatementTarget,
} from "./note-writes";

// recall (chunks) + the cold-start write door.
export {
  recallMemory,
  writeMemoryChunk,
  type RecallMemoryHit,
  memoryChunkKindSchema,
  type MemoryChunkKind,
} from "./chunks";

// Past chats are searchable (journal.md section 3).
export {
  chatExchangeKey,
  chatExchangeRefSchema,
  chatTurnExcerpt,
  readChatExchangeTurns,
  recallChatExchanges,
  type ChatExchangeHit,
  type ChatExchangeRef,
  type ChatExchangeTurn,
} from "./chat-exchanges";

export { ENTITY_KINDS, entityKindSchema, type EntityKind } from "./entity-graph";

export { describeCorrespondentHistory } from "./correspondents";

export {
  readUserContext,
  readUserContextItems,
  type UserContext,
  type UserContextItem,
} from "./user-context";

export { readUserLocation, type UserLocation } from "./location";

// The activity record (ADR-0118 decision 6): events in time order and the coverage of each source.
export {
  activityActorLabel,
  listActivity,
  countActivityActs,
  readActivity,
  type ActivityEvent,
} from "./activity";

export { readKnownActs, type KnownAct, type KnownActsRead } from "./known-acts";

// The state of each mailed loop (ADR-0120): the store first, a live read only when it is ambiguous.
export {
  verifyLoops,
  type ExtraLoopMail,
  type VerifyLoopsArgs,
  type VerifyLoopsResult,
} from "./loops";

// Cross-module helpers for replicache, triage, briefing, tools, and todos.
export { valueSignature } from "./signature";

export { isUninformativeRelationshipFact } from "./fact-policy";

export { readSenderPerson } from "./significance";

export { type Significance } from "@alfred/contracts";

// The mail facts of one stored Gmail message (`docs/theory/triage.md` § The mail facts).
export {
  loadMailFacts,
  MAIL_FACTS_BODY_MAX_CHARS,
  readMailFacts,
  type MailFacts,
  type MailFactsContext,
  type MailFactsRow,
  type MailOwnReply,
  type MailRecipient,
} from "./mail-facts";

// The deterministic sender parse (ADR-0042). Triage and the mail-facts reader share it.
export {
  canonicalizeEmailForMatch,
  extractSenderContext,
  isHumanLikeSender,
  recipientAddresses,
  type ExtractSenderContextArgs,
  type SenderContextResult,
} from "./sender-context";

export {
  editStandingInstruction,
  forgetInstructionEntry,
  forgetStandingInstruction,
  isInstructionRow,
  listStandingInstructions,
  // Chat capture uses `saveStandingInstruction` (ADR-0113). The v1 writer stays in the inner
  // module for its tests until the v1 rows migrate (plan PR 5).
  saveStandingInstruction,
  checkStandingInstructionCapture,
  type SaveStandingInstructionInput,
  type StandingInstructionCaptureRefusal,
  type ActiveStandingInstruction,
} from "./standing-instructions";

// Triage and the briefing composer read the instructions in the user's words (triage slice 4a).
export {
  instructionsInWordsOf,
  readActiveInstructions,
  readInstructionsInWords,
  renderInstructionsInWords,
  type ActiveInstruction,
  type InstructionInWords,
  type InstructionsInWordsRead,
} from "./instructions-in-words";

export { memoryWorker } from "./worker";

// The composition root builds this with the Gmail sender adapter (ADR-0089).
export { buildMemoryExtractionWorkflow } from "./memory-extraction";

// One result value per memory-extraction run (#1109). The smoke parses it from `agent_runs.output`.
export {
  describeMemoryExtractionOutcome,
  memoryExtractionOutcomeSchema,
  summarizeMemoryExtractionRun,
  type MemoryExtractionOutcome,
  type MemoryExtractionRunCounts,
} from "./memory-extraction-outcome";

// The cold-start prior for triage (ADR-0050 D1). One indexed point read; no memory search on the hot path.
export { readUserContextLine, type UserContextLine } from "./user-context-line";

// ── memory acquisition sub-areas: cold-start research, drift audit, web search ──
export { coldStartResearchWorkflow } from "./cold-start";

export {
  selfIngestionCount,
  attentionShare7d,
  todoDismissDoneRatio,
  DRIFT_METRICS,
  type DriftMetricName,
  type MetricResult,
  type DriftHealthCheckResult,
} from "./drift-audit";

export { runWebSearch, type WebSearchArgs, type WebSearchResult } from "./web-search";
