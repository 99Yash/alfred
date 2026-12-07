-- ADR-0138 amendment 2026-12-07, decision 4. A repair offer is now a list, "connectNudges", and a
-- reconnect names the credential that it repairs. A stored reconnect has no credential, so it
-- cannot show the correct account or hide when the repair is done: this removes it. A stored
-- connect names its provider, which is all a connect needs, so it moves into the list. The card
-- of each call stays, so the history keeps the failure.
UPDATE "chat_messages" AS m
SET "tool_calls" = (
  SELECT jsonb_agg(
    CASE
      WHEN NOT (t.elem ? 'connectNudge') THEN t.elem
      WHEN t.elem->'connectNudge'->>'action' = 'connect'
        THEN (t.elem - 'connectNudge')
          || jsonb_build_object('connectNudges', jsonb_build_array(t.elem->'connectNudge'))
      ELSE t.elem - 'connectNudge'
    END
    ORDER BY t.ord
  )
  FROM jsonb_array_elements(m."tool_calls") WITH ORDINALITY AS t(elem, ord)
)
WHERE jsonb_typeof(m."tool_calls") = 'array'
  AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(m."tool_calls") AS e(elem) WHERE e.elem ? 'connectNudge'
  );
