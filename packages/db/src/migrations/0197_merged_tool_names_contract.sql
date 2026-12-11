-- run-surface.md decision 26, the contract step of the merge. This release merges five tools into
-- alfred.record.find, alfred.record.get, and alfred.artifacts.append. A merge changes the input, so
-- the old names are in MERGED_TOOL_NAMES (packages/contracts/src/tools.ts), not in
-- LEGACY_TOOL_NAMES, and the parse of a row that a run reads to act refuses them. This migration
-- checks that no such row holds one of them.
--
-- It does not rewrite rows. On 2026-12-11 production held 0 of these rows and 0 open runs. A
-- `system.*` tool never takes a policy override, so the policy check is only a guard. If the
-- check fails, the predeploy stops, the old server keeps serving, and the rewrite comes in its own
-- migration.
--
-- A row of history (a tool call, a decided approval, a script ledger, a chat message) keeps its
-- old name, so it is not checked. A JSON value is matched as an exact string with its quotes.
DO $$
DECLARE
  legacy text[] := ARRAY[
    'system.search_context',
    'system.corpus_search',
    'system.read_chat_history',
    'system.append_artifact_page',
    'system.append_artifact_section'
  ];
  policies bigint;
  revisions bigint;
  stagings bigint;
  runs bigint;
BEGIN
  SELECT count(*) INTO policies
  FROM "user_action_policies" p, jsonb_each(p."integration_rules") r
  WHERE jsonb_typeof(r.value -> 'toolOverrides') = 'object'
    AND EXISTS (
      SELECT 1 FROM jsonb_object_keys(r.value -> 'toolOverrides') k WHERE k = ANY (legacy)
    );

  SELECT count(*) INTO revisions
  FROM "workflow_revisions" w
  WHERE w."allowed_tools" && legacy
    OR EXISTS (
      SELECT 1 FROM unnest(legacy) l
      WHERE strpos(coalesce(w."required_capabilities"::text, ''), '"' || l || '"') > 0
        OR strpos(coalesce(w."authoring_proposal"::text, ''), '"' || l || '"') > 0
    );

  SELECT count(*) INTO stagings
  FROM "action_stagings" s
  WHERE s."status" IN ('pending', 'approved')
    AND (
      s."tool_name" = ANY (legacy)
      OR EXISTS (
        SELECT 1 FROM unnest(legacy) l
        WHERE strpos(coalesce(s."approval_cause"::text, ''), '"' || l || '"') > 0
          OR strpos(s."proposed_input"::text, '"' || l || '"') > 0
          OR strpos(coalesce(s."decided_input"::text, ''), '"' || l || '"') > 0
      )
    );

  SELECT count(*) INTO runs
  FROM "agent_runs" r
  WHERE r."status" IN ('pending', 'runnable', 'running', 'waiting', 'deferred')
    AND EXISTS (SELECT 1 FROM unnest(legacy) l WHERE strpos(to_jsonb(r)::text, '"' || l || '"') > 0);

  IF policies + revisions + stagings + runs > 0 THEN
    RAISE EXCEPTION 'Old names of merged tools in rows that a run reads to act: % policies, % workflow revisions, % open approvals, % open runs. Rewrite them to paths first (run-surface.md decision 26).',
      policies, revisions, stagings, runs;
  END IF;
END
$$;
