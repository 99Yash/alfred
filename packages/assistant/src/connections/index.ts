/**
 * Connections barrel: availability, object state, credential lifecycle, OAuth state, callback events.
 * It does not re-export `./ingestion` or `./mcp`: they load the BullMQ queue,
 * the Gmail graph, a live-client cache, and the vault. Each has its own subpath.
 * `check:architecture` walks reachability to enforce this, because the queue builds
 * lazily and no load probe would notice. HTTP routes live in `packages/http/src/connections/`.
 */

export {
  readIntegrationAvailability,
  readFreshIntegrationAvailability,
  readIntegrationStatus,
  type BriefingBrokenConnections,
  readBriefingBrokenConnections,
} from "./availability";

export { checkRepairs } from "./repair-check";

export {
  type BrokenConnection,
  listBrokenConnections,
  brokenConnectionRepairPath,
  BROKEN_CONNECTION_GUIDANCE,
  describeBrokenConnection,
} from "./broken-connection-facts";

export {
  alertableIntegration,
  readDeliveryAlerts,
  toDeliveryAlerts,
  type DeliveryAlertVerdict,
} from "./delivery-alerts";

export {
  eventDeliveryRows,
  readEventSourceHealth,
  type AccountDeliveryHealthReader,
  type EventSourceHealth,
  type EventSourceHealthMap,
} from "./event-source-health";

export {
  type GoogleCredentialLifecycleHandler,
  GoogleCredentialNotFoundError,
  registerGoogleCredentialLifecycleHandler,
  upsertGoogleCredentialConnection,
  ownsGoogleCredential,
  disconnectGoogleCredentialConnection,
} from "./google-credential-lifecycle";

export {
  documentAskReducer,
  gmailMessageLocatorSchema,
  type DocumentAskNoopReason,
  type DocumentAskOpenResult,
  type DocumentAskReducer,
  type DocumentAskResolution,
  type GmailMessageLocator,
  type OpenDocumentAskInput,
  startDocumentAskReconciler,
  stopDocumentAskReconciler,
} from "./document-asks";

export {
  createPinnedDispatcher,
  hasCredentialQuery,
  hasUrlUserinfo,
  HostedEndpointError,
  hostedEndpointErrorFrom,
  isBlockedHost,
  isBlockedIp,
  isCredentialParamName,
  pinningLookup,
  validatePublicWebUrl,
  type DnsLookupAll,
  type HostedDispatcherTimeouts,
} from "./hosted-endpoint";

export {
  findContactValue,
  findProvenSecret,
  OUTBOUND_VALUE_NAMES,
  type WebSearchRefusal,
} from "./outbound-values";

export {
  checkFactReplay,
  FACT_REPLAY_VERDICTS,
  type FactReplayResult,
  listFactReplayUsers,
  approvedMcpHealthConnectionId,
  approvedMcpHealthExternalId,
  candidateIdentity,
  deliveryInstantNow,
  deliveryInstantOf,
  findObjectsByKey,
  findObjectsByNumber,
  findObjectsByReference,
  keyedObjectsOf,
  keysOfObjects,
  newestObjectFirst,
  objectColumns,
  objectKeyForms,
  objectKeyGaps,
  type ObjectRow,
  deliveryInstantSchema,
  identityProbeFromGatedLinks,
  MCP_APPROVED_HEALTH_EVENT_TYPE,
  MCP_APPROVED_HEALTH_KEY_KIND,
  MCP_APPROVED_HEALTH_KIND,
  objectStateFoldConsumers,
  objectStateStore,
  proposeReconcileCandidates,
  reconcileEvidence,
  selectPrimaryReconciledObject,
  receiptDeliveryInstant,
  type ApprovedMcpHealthEvent,
  type CandidateKey,
  type ClosureReading,
  type DeliveryInstant,
  type ObjectState,
  type ObjectStateStore,
  type ReconcileCandidates,
  type ReconcileResult,
  type ReconciledObject,
  readStateChangeTimes,
} from "./object-state";

export {
  ACTIVITY_SOURCE_SLUGS,
  arrivalWindowOf,
  pageGithubActivityDocuments,
  readActivityCoverage,
  readGithubActivityDocument,
  settleActivityCoverage,
  readGithubSelf,
  reduceGithubActivity,
  type ActivityCoverage,
  type ActivityWindow,
  type GithubFamilyHead,
  type ReadFamilyHeads,
  type SilenceEvidence,
  type UnsettledActivityCoverage,
} from "./activity";

export {
  disconnectIntegrationCredential,
  openConnect,
  recordConnectionAct,
  recordMcpConnectionAct,
  settleConnect,
} from "./connection-acts";

export { oauthHandshake, type OAuthHandshake, type OAuthHandshakeState } from "./oauth-state";

export { publishGoogleCallbackCompleted } from "./google-callback-events";

export { readRawReceiptInventory, seenRawKinds } from "./raw-receipt-inventory";

export {
  readReceiptDocument,
  receiptDocumentJoin,
  type ReceiptDocument,
} from "./ingestion/receipt-document";

export { GMAIL_POLL_SWEEP_INTERVAL_MS } from "./ingestion/gmail-delivery-policy";

export {
  gmailPushStaleStatus,
  readGmailDeliveryFacts,
  readGmailMailSight,
  type GmailDeliveryFacts,
  type GmailMailSight,
  type GmailMailSightGap,
} from "./ingestion/gmail-delivery-facts";
