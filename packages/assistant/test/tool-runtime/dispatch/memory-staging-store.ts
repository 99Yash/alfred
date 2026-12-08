/**
 * In-memory {@link StagingStore}. It lives in `test/` so production cannot select it.
 * `staging-store-contract.ts` runs the same suite against this and Postgres.
 */

import {
  assertNever,
  cancellationFenceSchema,
  currentToolName,
  hashToolInput,
  isTerminalStatus,
  toJsonValue,
  type ActionStagingStatus,
  type CancellationFence,
  type RunStatus,
} from "@alfred/contracts";

import {
  attemptKeyFor,
  effectKeyFor,
  effectsColumn,
  isInterruptedClaim,
  isRunnableStaging,
  outcomeForInsert,
  stagingMayHaveRun,
  type StagingInsertValues,
  type StagingRow,
  type StagingStore,
} from "../../../src/tool-runtime/internal/dispatch/staging-store";
import type { DispatchStepLease } from "@alfred/assistant/tool-runtime";

/** The gate's view plus what the contract reads back. */
interface StoredRow extends StagingRow {
  userId: string;
  toolCallId: string;
  decidedAt: Date | null;
  executedAt: Date | null;
  providerRef: string | null;
  rowVersion: number;
}

export interface MemoryStagingStore extends StagingStore {
  seedRun(runId: string, status: RunStatus, fence?: CancellationFence): void;
  /** Models the approval API, not the store. */
  decide(
    stagingId: string,
    decision: {
      status: ActionStagingStatus;
      decidedInput?: unknown;
      rejectReason?: string | null;
      decidedAt?: Date;
    },
  ): void;
  /** Includes columns `StagingRow` does not carry. */
  readBack(stagingId: string): StoredRow | null;
  /** Every row, in insertion order. */
  rows(): readonly StoredRow[];
}

function conflictKey(runId: string, toolCallId: string): string {
  return `${runId}\x00${toolCallId}`;
}

export function memoryStagingStore(): MemoryStagingStore {
  const runs = new Map<string, RunStatus>();
  /** Cancellation generation per run. Unseeded means 0, the Postgres default. */
  const fences = new Map<string, number>();
  const byId = new Map<string, StoredRow>();
  const byConflictKey = new Map<string, string>();
  let nextId = 0;

  function mustGet(stagingId: string): StoredRow {
    const row = byId.get(stagingId);

    if (!row) throw new Error(`[memory-staging-store] no row '${stagingId}'`);

    return row;
  }

  /** The Postgres lease check. A seeded run is at attempt 0, the Postgres default. */
  function checkLease(lease: DispatchStepLease): "lease_lost" | "fenced" | "run_ended" | null {
    const status = runs.get(lease.runId);

    if (status === undefined || lease.attempt !== 0) return "lease_lost";

    if (status === "cancelled" || (fences.get(lease.runId) ?? 0) !== lease.fence.generation) {
      return "fenced";
    }

    return isTerminalStatus(status) ? "run_ended" : null;
  }

  /** A copy, so a caller cannot mutate storage. */
  function project(row: StoredRow): StagingRow {
    return {
      id: row.id,
      runId: row.runId,
      status: row.status,
      requiresApproval: row.requiresApproval,
      approvalReason: row.approvalReason,
      toolName: row.toolName,
      riskTier: row.riskTier,
      proposedInput: row.proposedInput,
      displayInput: row.displayInput,
      proposedInputHash: row.proposedInputHash,
      decidedInput: row.decidedInput,
      rejectReason: row.rejectReason,
      executeResult: row.executeResult,
      executeSanitized: row.executeSanitized,
      executeEffects: row.executeEffects,
      executeError: row.executeError,
      dispatchClaimedAt: row.dispatchClaimedAt,
      notifyAfterAt: row.notifyAfterAt,
      notifiedAt: row.notifiedAt,
      expiresAt: row.expiresAt,
      outcome: row.outcome,
      effectKey: row.effectKey,
      attemptKey: row.attemptKey,
      requestHash: row.requestHash,
    };
  }

  return {
    seedRun(runId, status, fence) {
      runs.set(runId, status);
      fences.set(runId, fence?.generation ?? 0);
    },

    decide(stagingId, decision) {
      const row = mustGet(stagingId);
      row.status = decision.status;

      if (decision.decidedInput !== undefined) {
        row.decidedInput = toJsonValue(decision.decidedInput);
      }

      if (decision.rejectReason !== undefined) row.rejectReason = decision.rejectReason;
      row.decidedAt = decision.decidedAt ?? new Date();
      row.rowVersion += 1;
    },

    readBack(stagingId) {
      const row = byId.get(stagingId);

      return row ? { ...row } : null;
    },

    rows() {
      return [...byId.values()].map((row) => ({ ...row }));
    },

    async findPriorRejection(query) {
      // Mirrors `ORDER BY decided_at DESC`. Postgres puts a null first, this fake last.
      // A rejected row always has `decided_at`, so the difference cannot occur.
      const candidates = [...byId.values()].filter(
        (row) =>
          row.runId === query.runId &&
          // Mirrors the query: a row that the next build wrote holds the run-surface path.
          currentToolName(row.toolName) === query.toolName &&
          (row.proposedInputHash === query.proposedInputHash ||
            (query.input !== undefined &&
              (hashToolInput(query.toolName, row.proposedInput) === query.proposedInputHash ||
                (row.decidedInput !== null &&
                  hashToolInput(query.toolName, row.decidedInput) === query.proposedInputHash)))) &&
          (query.statuses.some((status) => status === row.status) ||
            (row.status === "expired" && stagingMayHaveRun(row))),
      );

      candidates.sort((a, b) => (b.decidedAt?.getTime() ?? 0) - (a.decidedAt?.getTime() ?? 0));
      const [hit] = candidates;

      if (hit === undefined) return null;

      return {
        reason: hit.rejectReason,
        approvalReason: hit.approvalReason,
        status: hit.status,
        ...(stagingMayHaveRun(hit) ? { mayHaveRun: true as const } : {}),
      };
    },

    async findUnresolvedUnknown(query) {
      const row = [...byId.values()].find(
        (candidate) =>
          candidate.userId === query.userId &&
          candidate.requestHash === query.requestHash &&
          candidate.outcome === "unknown",
      );

      return row ? project(row) : null;
    },

    async readRunStatus(runId) {
      return runs.get(runId) ?? null;
    },

    async readCancellationFence(runId) {
      return cancellationFenceSchema.parse({ generation: fences.get(runId) ?? 0 });
    },

    async readThreadFullAutonomy() {
      return false;
    },

    async readStaging(query) {
      const id = byConflictKey.get(conflictKey(query.runId, query.toolCallId));

      return id === undefined ? null : project(mustGet(id));
    },

    async upsertStaging(values: StagingInsertValues) {
      const key = conflictKey(values.runId, values.toolCallId);
      const existingId = byConflictKey.get(key);

      if (existingId !== undefined) {
        // The no-op conflict SET: return the stored row unchanged, as Postgres does.
        return { row: project(mustGet(existingId)), wasInserted: false };
      }

      nextId += 1;
      const id = values.id ?? `as_mem_${nextId}`;

      const row: StoredRow = {
        id,
        userId: values.userId,
        runId: values.runId,
        toolCallId: values.toolCallId,
        riskTier: values.riskTier,
        status: values.status ?? "pending",
        requiresApproval: values.requiresApproval,
        approvalReason: values.approvalReason ?? null,
        toolName: values.toolName,
        proposedInput: values.proposedInput,
        displayInput: values.displayInput,
        proposedInputHash: values.proposedInputHash,
        decidedInput: values.decidedInput ?? null,
        rejectReason: values.rejectReason ?? null,
        decidedAt: values.decidedAt ?? null,
        executeResult: values.executeResult ?? null,
        executeSanitized: values.executeSanitized ?? false,
        executeEffects: values.executeEffects ?? null,
        executeError: values.executeError ?? null,
        executedAt: values.executedAt ?? null,
        dispatchClaimedAt: values.dispatchClaimedAt ?? null,
        notifyAfterAt: values.notifyAfterAt ?? null,
        notifiedAt: values.notifiedAt ?? null,
        expiresAt: values.expiresAt ?? null,
        outcome: outcomeForInsert(values),
        effectKey: effectKeyFor(values.runId, values.toolCallId),
        attemptKey: attemptKeyFor(values.runId, values.toolCallId),
        requestHash: values.requestHash,
        providerRef: values.providerRef ?? null,
        rowVersion: values.rowVersion ?? 1,
      };

      byId.set(id, row);
      byConflictKey.set(key, id);

      return { row: project(row), wasInserted: true };
    },

    async promotePendingApproval(stagingId, promotion) {
      const row = mustGet(stagingId);

      if (row.status !== "pending" || row.requiresApproval) return null;
      row.approvalReason = promotion.approvalReason;
      row.riskTier = promotion.riskTier;
      row.proposedInput = promotion.proposedInput;
      row.displayInput = promotion.displayInput;
      row.proposedInputHash = promotion.proposedInputHash;
      row.requiresApproval = true;
      row.outcome = "awaiting_approval";
      row.notifyAfterAt = promotion.notifyAfterAt;
      row.expiresAt = promotion.expiresAt;
      row.rowVersion += 1;

      return project(row);
    },

    async claimDispatch(stagingId, lease, claimedAt) {
      const loss = checkLease(lease);

      if (loss) return loss;

      const row = mustGet(stagingId);

      if (row.runId !== lease.runId || !isRunnableStaging(row) || stagingMayHaveRun(row)) {
        return "not_claimable";
      }

      row.dispatchClaimedAt = claimedAt;
      row.rowVersion += 1;

      return "claimed";
    },

    async restageInterrupted(stagingId, lease, restage) {
      const loss = checkLease(lease);

      if (loss) return { kind: loss };

      const row = mustGet(stagingId);

      if (row.runId !== lease.runId || !isInterruptedClaim(row)) {
        return { kind: "moved", row: project(row) };
      }

      row.status = "pending";
      row.requiresApproval = true;
      row.approvalReason = null;
      row.outcome = "awaiting_approval";
      row.riskTier = restage.riskTier;
      row.proposedInput = restage.proposedInput;
      row.displayInput = restage.displayInput;
      row.decidedAt = null;
      row.notifyAfterAt = restage.notifyAfterAt;
      row.notifiedAt = null;
      row.expiresAt = restage.expiresAt;
      row.rowVersion += 1;

      return { kind: "restaged", row: project(row) };
    },

    async readProviderRef(stagingId) {
      return byId.get(stagingId)?.providerRef ?? null;
    },

    async recordProviderRef(stagingId, ref) {
      const row = mustGet(stagingId);
      row.providerRef ??= ref;

      return row.providerRef;
    },

    async commitStaging(stagingId, expected, commit) {
      const row = mustGet(stagingId);

      if (row.dispatchClaimedAt?.getTime() !== expected.dispatchClaimedAt?.getTime()) return false;

      const isObservedState = row.status === expected.status && row.outcome === expected.outcome;

      const isUnenrichedAggregateState =
        row.status === commit.status &&
        row.outcome === commit.outcome &&
        (commit.status === "executed" ? row.executeResult === null : row.executeError === null);

      if (!isObservedState && !isUnenrichedAggregateState) return false;

      switch (commit.status) {
        case "failed":
          row.status = "failed";
          row.outcome = commit.outcome;
          row.executeError = commit.error;
          row.executedAt = commit.executedAt;
          break;
        case "executed":
          row.status = "executed";
          row.outcome = commit.outcome;
          row.executeResult = commit.result === undefined ? null : commit.result;
          row.executeSanitized = commit.sanitized;
          row.executeEffects = effectsColumn(commit.effects);
          row.executedAt = commit.executedAt;
          break;
        default:
          assertNever(commit, "staging commit status");
      }

      row.rowVersion += 1;

      return true;
    },
  };
}
