CREATE TABLE "connection_acts" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"service" text NOT NULL,
	"mcp_server_id" text,
	"account_id" text,
	"mcp_connection_id" text,
	"account_label" text,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"outcome" text,
	CONSTRAINT "connection_acts_kind_valid" CHECK ("connection_acts"."kind" IN ('connect', 'disconnect')),
	CONSTRAINT "connection_acts_service_valid" CHECK ("connection_acts"."service" IN ('calendar', 'clickup', 'contacts', 'custom_mcp', 'docs', 'drive', 'github', 'gmail', 'google', 'imessage', 'linear', 'notion', 'polylane', 'railway', 'sentry', 'sheets', 'slack', 'slides', 'vercel')),
	CONSTRAINT "connection_acts_service_server" CHECK (("connection_acts"."service" = 'custom_mcp') = ("connection_acts"."mcp_server_id" IS NOT NULL)),
	CONSTRAINT "connection_acts_account_one" CHECK (num_nonnulls("connection_acts"."account_id", "connection_acts"."mcp_connection_id") <= 1),
	CONSTRAINT "connection_acts_outcome_valid" CHECK (("connection_acts"."outcome" IS NULL) OR ("connection_acts"."outcome" IN ('done', 'failed', 'refused'))),
	CONSTRAINT "connection_acts_end_pair" CHECK (("connection_acts"."ended_at" IS NULL) = ("connection_acts"."outcome" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "connection_acts" ADD CONSTRAINT "connection_acts_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection_acts" ADD CONSTRAINT "connection_acts_mcp_server_owner_fk" FOREIGN KEY ("mcp_server_id","user_id") REFERENCES "public"."mcp_servers"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "connection_acts_user_started_idx" ON "connection_acts" USING btree ("user_id","started_at");--> statement-breakpoint
CREATE INDEX "connection_acts_mcp_server_idx" ON "connection_acts" USING btree ("mcp_server_id","user_id") WHERE "connection_acts"."mcp_server_id" IS NOT NULL;--> statement-breakpoint
CREATE OR REPLACE FUNCTION connection_acts_guard() RETURNS TRIGGER AS $$
BEGIN
  -- The cascade from "user" is the only delete.
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'connection_acts keeps each act: DELETE rejected (issue #2061)';
  END IF;
  -- One close, and no change of what the start recorded.
  IF OLD.ended_at IS NOT NULL
    OR NEW.ended_at IS NULL
    OR OLD.id IS DISTINCT FROM NEW.id
    OR OLD.user_id IS DISTINCT FROM NEW.user_id
    OR OLD.kind IS DISTINCT FROM NEW.kind
    OR OLD.service IS DISTINCT FROM NEW.service
    OR OLD.mcp_server_id IS DISTINCT FROM NEW.mcp_server_id
    OR OLD.started_at IS DISTINCT FROM NEW.started_at
  THEN
    RAISE EXCEPTION 'connection_acts closes one time and changes nothing else (issue #2061)';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER connection_acts_guard
  BEFORE UPDATE OR DELETE ON "connection_acts"
  FOR EACH ROW EXECUTE FUNCTION connection_acts_guard();
