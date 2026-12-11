import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { createId, lifecycle_dates } from "../helpers";
import { user } from "./auth";

/**
 * The demo `notes` table (ADR-0137 decision 8). No code reads or writes it. It stays in the schema
 * for one release, because the old server still reads it while `db:predeploy` runs. The next
 * migration drops it, and the new `notes` table of memory.md section 3.2 takes the name.
 */
export const notes = pgTable("notes", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => createId("note")),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  text: text("text").notNull(),
  rowVersion: integer("row_version").notNull().default(0),
  ...lifecycle_dates,
});

export type Note = typeof notes.$inferSelect;
