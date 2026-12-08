-- run-surface.md decision 16, the contract step. PR #1985 renamed each tool to its path. Until
-- this release, the parse of a row that a run reads to act also mapped an old name. This release
-- makes that parse strict, so this migration checks that no such row holds an old name.
--
-- It does not rewrite rows. On 2026-12-08 production held 0 of these rows and 0 open runs, and no
-- server of the current release writes an old name. If the check fails, the predeploy stops, the
-- old server keeps serving, and the rewrite comes in its own migration.
--
-- The names are the keys of LEGACY_TOOL_NAMES in packages/contracts/src/tools.ts. A row of
-- history (a tool call, a decided approval, a script ledger, a chat message) keeps its old name,
-- so it is not checked. A JSON value is matched as an exact string with its quotes.
DO $$
DECLARE
  legacy text[] := ARRAY[
    'system.current_time',
    'system.author_workflow',
    'system.recover_workflow',
    'system.activate_workflow',
    'system.spawn_sub_agent',
    'system.read_scratch',
    'system.load_result',
    'system.write_scratch',
    'system.promote',
    'system.remember',
    'system.list_instructions',
    'system.forget_instruction',
    'system.edit_instruction',
    'system.list_todos',
    'system.resolve_todo',
    'system.suggest_todo',
    'system.web_search',
    'system.fetch_url',
    'system.create_artifact',
    'system.update_artifact',
    'system.ask_user',
    'sheets.append_values',
    'contacts.search',
    'contacts.list',
    'contacts.get',
    'vercel.list_projects',
    'vercel.list_deployments',
    'vercel.redeploy',
    'vercel.request'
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
    RAISE EXCEPTION 'Old tool names in rows that a run reads to act: % policies, % workflow revisions, % open approvals, % open runs. Rewrite them to paths first (run-surface.md decision 16).',
      policies, revisions, stagings, runs;
  END IF;
END
$$;
