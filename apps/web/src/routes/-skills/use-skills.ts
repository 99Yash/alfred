import {
  SYNC_MODEL,
  type SyncedSkill,
  type SyncedSkillRevision,
  type SyncedSkillRun,
} from "@alfred/sync";
import { useCallback } from "react";
import type { ReadTransaction } from "replicache";
import { useReplicacheSubscription } from "~/lib/replicache/use-replicache-subscription";

interface SkillListItem {
  skill: SyncedSkill;
  /** A proposed body waits for the owner. */
  needsReview: boolean;
}

export interface SkillsState {
  skills: SkillListItem[];
  loading: boolean;
  error: string | null;
  initialPullPending: boolean;
  retry: () => void;
}

const isProposal = (revision: SyncedSkillRevision) => revision.review === "pending";

const scanSkillList = async (tx: ReadTransaction) =>
  Promise.all([SYNC_MODEL.skill.scan(tx), SYNC_MODEL.skillrev.scan(tx)]);

const recentlyUpdatedFirst = ([skills, revisions]: [
  SyncedSkill[],
  SyncedSkillRevision[],
]): SkillListItem[] => {
  const proposed = new Set(revisions.filter(isProposal).map((revision) => revision.skillId));

  return skills
    .toSorted((a, b) => (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt))
    .map((skill) => ({ skill, needsReview: proposed.has(skill.id) }));
};

export function useSkills(): SkillsState {
  const { data, loading, error, initialPullPending, retry } = useReplicacheSubscription(
    scanSkillList,
    recentlyUpdatedFirst,
  );

  return { skills: data ?? [], loading, error, initialPullPending, retry };
}

interface SkillDetail {
  skill: SyncedSkill | null;
  /** The live body. */
  revision: SyncedSkillRevision | null;
  /** The body that waits for the owner. The server holds at most one for each skill. */
  proposal: SyncedSkillRevision | null;
  runs: SyncedSkillRun[];
}

export interface SkillDetailState extends SkillDetail {
  loading: boolean;
  error: string | null;
  initialPullPending: boolean;
  retry: () => void;
}

const scanSkillTables = async (tx: ReadTransaction) =>
  Promise.all([
    SYNC_MODEL.skill.scan(tx),
    SYNC_MODEL.skillrev.scan(tx),
    SYNC_MODEL.skillrun.scan(tx),
  ]);

const skillMissing = (detail: SkillDetail) => detail.skill === null;

export function useSkillDetail(slug: string): SkillDetailState {
  const selectSkill = useCallback(
    ([skills, revisions, skillRuns]: [SyncedSkill[], SyncedSkillRevision[], SyncedSkillRun[]]) => {
      const skill = skills.find((s) => s.slug === slug) ?? null;

      return {
        skill,
        revision: revisions.find((revision) => revision.id === skill?.currentRevisionId) ?? null,
        proposal:
          revisions.find((revision) => revision.skillId === skill?.id && isProposal(revision)) ??
          null,
        runs: skillRuns
          .filter((run) => run.skillId === skill?.id)
          .toSorted((a, b) => b.startedAt.localeCompare(a.startedAt)),
      } satisfies SkillDetail;
    },
    [slug],
  );

  const { data, loading, error, initialPullPending, retry } = useReplicacheSubscription(
    scanSkillTables,
    selectSkill,
    { isEmpty: skillMissing },
  );

  return {
    skill: data?.skill ?? null,
    revision: data?.revision ?? null,
    proposal: data?.proposal ?? null,
    runs: data?.runs ?? [],
    loading,
    error,
    initialPullPending,
    retry,
  };
}
