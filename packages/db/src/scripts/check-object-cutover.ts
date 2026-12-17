import { sql } from "drizzle-orm";
import { closeConnections, db } from "../index";

/**
 * A push to main starts predeploy while the previous server still serves. Drizzle would
 * apply 0203 and 0204 together. Refuse that jump on an existing installation. A new
 * database has no old index or previous writer. Remove this guard after the cutover.
 */
try {
  const { rows } = await db().execute(sql`
    select 1
    where to_regclass('integration_objects_identity_idx') is not null
      and to_regclass('integration_objects_stable_id_idx') is null
  `);

  if (rows.length > 0) {
    throw new Error(
      "Deploy the 0203 compatibility build and drain previous writers before 0204. See ADR-0141 slice 1.",
    );
  }
} finally {
  await closeConnections();
}
