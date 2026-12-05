CREATE TABLE "instructions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"value" jsonb NOT NULL,
	"status" text NOT NULL,
	"evidence" jsonb NOT NULL,
	"producer" jsonb NOT NULL,
	"valid_from" timestamp with time zone,
	"valid_until" timestamp with time zone,
	"supersedes_id" text,
	"row_version" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT current_timestamp,
	CONSTRAINT "instructions_status_valid" CHECK ("instructions"."status" IN ('confirmed', 'edited', 'rejected')),
	CONSTRAINT "instructions_cites_user" CHECK (jsonb_typeof("instructions"."evidence") = 'array' AND ("instructions"."status" <> 'confirmed' OR "instructions"."evidence" @> '[{"kind":"chat_message"}]'::jsonb OR "instructions"."evidence" @> '[{"kind":"user_edit"}]'::jsonb OR "instructions"."evidence" @> '[{"kind":"tool_approval"}]'::jsonb)),
	CONSTRAINT "instructions_evidence_items_shape" CHECK (NOT jsonb_path_exists("instructions"."evidence", '$[*] ? (!exists(@.kind) || @.kind.type() != "string" || !(@.kind == "chat_message" || @.kind == "document" || @.kind == "observation" || @.kind == "user_edit" || @.kind == "tool_approval" || @.kind == "web_page"))') AND NOT jsonb_path_exists("instructions"."evidence", '$[*] ? ((@.kind == "chat_message" || @.kind == "document" || @.kind == "observation") && (!exists(@.id) || @.id.type() != "string" || @.id == ""))') AND NOT jsonb_path_exists("instructions"."evidence", '$[*] ? ((@.kind == "user_edit") && (!exists(@.at) || @.at.type() != "string" || @.at == ""))') AND NOT jsonb_path_exists("instructions"."evidence", '$[*] ? ((@.kind == "tool_approval") && (!exists(@.stagingId) || @.stagingId.type() != "string" || @.stagingId == ""))') AND NOT jsonb_path_exists("instructions"."evidence", '$[*] ? ((@.kind == "web_page") && (!exists(@.url) || @.url.type() != "string" || @.url == ""))')),
	CONSTRAINT "instructions_producer_shape" CHECK (jsonb_typeof("instructions"."producer") = 'object' AND "instructions"."producer" ? 'pipeline')
);
--> statement-breakpoint
ALTER TABLE "instructions" ADD CONSTRAINT "instructions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "instructions_user_status_idx" ON "instructions" USING btree ("user_id","status");--> statement-breakpoint
CREATE INDEX "instructions_supersedes_idx" ON "instructions" USING btree ("supersedes_id");--> statement-breakpoint
-- ADR-0137 decision 9, the expand step: copy the standing instructions into "instructions" with
-- their ids, so observations, triage traces, and value.instructionId links still resolve. The
-- rows stay in "user_facts" with their trigger: the server of the last release reads them until
-- the new server passes its health check. The contract migration copies the rows that the last
-- release wrote after this copy, then deletes the "user_facts" rows.
INSERT INTO "instructions" ("id", "user_id", "value", "status", "evidence", "producer", "valid_from", "valid_until", "supersedes_id", "row_version", "created_at", "updated_at")
SELECT "id", "user_id", "value",
  CASE "status" WHEN 'confirmed' THEN 'confirmed' WHEN 'rejected' THEN 'rejected' WHEN 'retired' THEN 'rejected' ELSE 'edited' END,
  "evidence", "producer", "valid_from", "valid_until", "supersedes_id", "row_version", "created_at", "updated_at"
FROM "user_facts"
WHERE "key" = 'standing_instruction';--> statement-breakpoint
-- ADR-0113 decision 3 moves with the rows: each change to what a reader sees raises the per-user
-- revision in the same transaction. The trigger comes after the copy, so the copy does not raise
-- the revision: the set does not change. The EXISTS guard skips a user that a cascade delete removes.
CREATE FUNCTION instructions_raise_set_revision() RETURNS TRIGGER AS $$
DECLARE
  uid text;
BEGIN
  IF TG_OP = 'UPDATE'
     AND (OLD.user_id, OLD.value, OLD.status, OLD.valid_from, OLD.valid_until)
         IS NOT DISTINCT FROM
         (NEW.user_id, NEW.value, NEW.status, NEW.valid_from, NEW.valid_until) THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'DELETE' THEN
    uid := OLD.user_id;
  ELSE
    uid := NEW.user_id;
  END IF;
  INSERT INTO "standing_instruction_set_revisions" ("user_id", "revision")
  SELECT uid, 1
  WHERE EXISTS (SELECT 1 FROM "user" WHERE "id" = uid)
  ON CONFLICT ("user_id") DO UPDATE
    SET "revision" = "standing_instruction_set_revisions"."revision" + 1,
        "updated_at" = now();
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER instructions_set_revision
AFTER INSERT OR UPDATE OR DELETE ON "instructions"
FOR EACH ROW EXECUTE FUNCTION instructions_raise_set_revision();
