CREATE TABLE "links" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"from_domain" text,
	"from_key" text NOT NULL,
	"to_domain" text,
	"to_key" text NOT NULL,
	"kind" text NOT NULL,
	"valid_from" timestamp with time zone,
	"valid_to" timestamp with time zone,
	"note_id" text,
	"statement_id" text,
	"fact_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT current_timestamp,
	CONSTRAINT "links_kind_valid" CHECK (("links"."kind" IN ('family', 'member_of', 'reports_to', 'works_at') OR "links"."kind" ~ '^other: [\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*[^\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]')),
	CONSTRAINT "links_from_shape" CHECK (CASE WHEN "links"."from_domain" IS NULL THEN "links"."from_key" = 'self' OR "links"."from_key" ~ '^words:[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*[^\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]' ELSE "links"."from_domain" <> '' AND "links"."from_key" <> '' END),
	CONSTRAINT "links_to_shape" CHECK (CASE WHEN "links"."to_domain" IS NULL THEN "links"."to_key" = 'self' OR "links"."to_key" ~ '^words:[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*[^\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]' ELSE "links"."to_domain" <> '' AND "links"."to_key" <> '' END),
	CONSTRAINT "links_one_source" CHECK (("links"."note_id" IS NULL) = ("links"."statement_id" IS NULL) AND num_nonnulls("links"."statement_id", "links"."fact_id") = 1),
	CONSTRAINT "links_statement_shape" CHECK ("links"."statement_id" IS NULL OR ("links"."note_id" <> '' AND "links"."statement_id" ~ '^st_[0-9a-z]{12}$')),
	CONSTRAINT "links_valid_window" CHECK ("links"."valid_from" IS NULL OR "links"."valid_to" IS NULL OR "links"."valid_to" >= "links"."valid_from")
);
--> statement-breakpoint
CREATE TABLE "notes" (
	"id" text PRIMARY KEY NOT NULL,
	"note_id" text NOT NULL,
	"user_id" text NOT NULL,
	"version" integer NOT NULL,
	"superseded_at" timestamp with time zone,
	"subject" text NOT NULL,
	"title" text NOT NULL,
	"names" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"thing_keys" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"thing_kind" text,
	"matter_status" text,
	"matter_origin" text,
	"matter_words" text,
	"statements" jsonb NOT NULL,
	"producer" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT current_timestamp,
	CONSTRAINT "notes_version_positive" CHECK ("notes"."version" >= 1),
	CONSTRAINT "notes_subject_valid" CHECK ("notes"."subject" IN ('matter', 'thing', 'user')),
	CONSTRAINT "notes_title_shape" CHECK ("notes"."title" ~ '^[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*[^\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'),
	CONSTRAINT "notes_names_shape" CHECK (jsonb_path_exists("notes"."names", 'strict $ ? (@.type() == "array" && !exists(@[*] ? (!exists(@ ? (@ like_regex "^[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*[^\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]")))))')),
	CONSTRAINT "notes_thing_keys_shape" CHECK (jsonb_path_exists("notes"."thing_keys", 'strict $ ? (@.type() == "array" && !exists(@[*] ? (!exists(@ ? (((@.domain.type() == "string" && @.domain != "") && (@.key.type() == "string" && @.key != "")) || (@.domain == null && @.key like_regex "^words:[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*[^\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]"))))))')),
	CONSTRAINT "notes_thing_header" CHECK (CASE WHEN "notes"."subject" = 'thing' THEN "notes"."thing_keys" <> '[]'::jsonb AND CASE WHEN "notes"."thing_kind" IS NULL THEN jsonb_path_exists("notes"."thing_keys", '$[*].domain ? (@ != null)') ELSE ("notes"."thing_kind" IN ('group', 'organization', 'person', 'place', 'product') OR "notes"."thing_kind" ~ '^other: [\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*[^\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]') END ELSE "notes"."thing_keys" = '[]'::jsonb AND "notes"."thing_kind" IS NULL END),
	CONSTRAINT "notes_matter_header" CHECK (CASE WHEN "notes"."subject" = 'matter' THEN "notes"."matter_status" IS NOT NULL AND "notes"."matter_status" IN ('closed', 'open') AND "notes"."matter_origin" IS NOT NULL AND "notes"."matter_origin" IN ('asked', 'noticed') AND ("notes"."matter_words" IS NULL OR "notes"."matter_words" ~ '^[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*[^\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]') ELSE num_nonnulls("notes"."matter_status", "notes"."matter_origin", "notes"."matter_words") = 0 END),
	CONSTRAINT "notes_statements_shape" CHECK ("notes"."statements" <> '[]'::jsonb AND jsonb_path_exists("notes"."statements", 'strict $ ? (@.type() == "array" && !exists(@[*] ? (!exists(@ ? (@.id like_regex "^st_[0-9a-z]{12}$" && (@.mark == "concluded" || @.mark == "confirmed" || @.mark == "user_said") && (@.state.status == "active" || @.state.status == "rejected" || @.state.status == "retired" || @.state.status == "superseded"))))))')),
	CONSTRAINT "notes_citations_shape" CHECK (jsonb_path_exists("notes"."statements", 'strict $ ? (@.type() == "array" && !exists(@[*] ? (!exists(@ ? (@.citations.size() > 0 && (@.citations.type() == "array" && !exists(@.citations[*] ? (!exists(@ ? ((@.kind == "chat_message" && (@.id.type() == "string" && @.id != "") && (@.quote.type() == "string" && @.quote != "")) || (@.kind == "document" && (@.id.type() == "string" && @.id != "")) || (@.kind == "observation" && (@.id.type() == "string" && @.id != "")) || (@.kind == "user_edit" && (@.surface.type() == "string" && @.surface != "") && (@.action == "confirm" || @.action == "create" || @.action == "edit") && (@.at.type() == "string" && @.at != ""))))))))))))')),
	CONSTRAINT "notes_user_mark_cites_user" CHECK (jsonb_path_exists("notes"."statements", 'strict $ ? (@.type() == "array" && !exists(@[*] ? (!exists(@ ? (@.mark == "concluded" || (@.mark == "confirmed" && exists(@.citations[*] ? (@.kind == "chat_message" || @.kind == "user_edit"))) || (@.mark == "user_said" && exists(@.citations[*] ? (@.kind == "chat_message" || (@.kind == "user_edit" && (@.action == "create" || @.action == "edit"))))))))))')),
	CONSTRAINT "notes_producer_shape" CHECK (jsonb_typeof("notes"."producer") = 'object' AND "notes"."producer" ? 'pipeline')
);
--> statement-breakpoint
ALTER TABLE "links" ADD CONSTRAINT "links_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "links" ADD CONSTRAINT "links_fact_id_observations_id_fk" FOREIGN KEY ("fact_id") REFERENCES "public"."observations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "links_from_idx" ON "links" USING btree ("user_id","from_domain","from_key");--> statement-breakpoint
CREATE INDEX "links_to_idx" ON "links" USING btree ("user_id","to_domain","to_key");--> statement-breakpoint
CREATE UNIQUE INDEX "links_statement_idx" ON "links" USING btree ("statement_id") WHERE "links"."statement_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "links_fact_idx" ON "links" USING btree ("fact_id");--> statement-breakpoint
CREATE UNIQUE INDEX "notes_version_idx" ON "notes" USING btree ("note_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "notes_current_idx" ON "notes" USING btree ("note_id") WHERE "notes"."superseded_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "notes_current_user_note_idx" ON "notes" USING btree ("user_id") WHERE "notes"."superseded_at" IS NULL AND "notes"."subject" = 'user';--> statement-breakpoint
CREATE INDEX "notes_user_subject_idx" ON "notes" USING btree ("user_id","subject");