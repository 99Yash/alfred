import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import type { ObjectVocabulary } from "@alfred/contracts";
import { parseStoredThingKey } from "@alfred/contracts/thing-key";
import { closeConnections, db } from "@alfred/db";
import { databaseEnv } from "@alfred/env/database";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import pg from "pg";
import { z } from "zod";

import { rowIdentity } from "../src/connections/object-state/row-identity";
import { dbBackedSkip } from "./support/db-backed";

/**
 * Migration 0205 builds the fact family key in SQL, and `rowIdentity` builds it in TypeScript. If
 * they differ, the next fold starts a second family for a migrated row. The test runs the real
 * migration files in a database of its own, because 0205 changes the tables that the other suites use.
 */

const MIGRATION = "0205_object_state_facts";

const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../db/src/migrations", import.meta.url));

interface StoredRow {
  vocabulary: ObjectVocabulary;
  kind: string;
  externalId: string;
  domain: string | null;
  key: string | null;
}

/** One row of each kind that a row could have when 0205 ran. The migration is history: add no kind. */
const ROWS: readonly StoredRow[] = [
  {
    vocabulary: "github",
    kind: "pull_request",
    externalId: "101",
    domain: "github.com",
    key: "https://github.com/o/r/pull/1",
  },
  {
    vocabulary: "github",
    kind: "ci_attempt",
    externalId: "check_suite:7",
    domain: "github.com",
    key: "o/r#7",
  },
  {
    vocabulary: "github",
    kind: "ci_target",
    externalId: "o/r#größe",
    domain: "github.com",
    // Not ASCII: the two hashes must read the same UTF-8 bytes.
    key: "o/r#größe",
  },
  {
    vocabulary: "railway",
    kind: "deployment_attempt",
    externalId: "deployment:d1",
    domain: "railway.com",
    key: "p1#d1",
  },
  {
    vocabulary: "railway",
    kind: "deployment_target",
    externalId: "p1/s1/e1",
    domain: "railway.com",
    key: "p1#s1#e1",
  },
  {
    vocabulary: "vercel",
    kind: "deployment_attempt",
    externalId: "deployment:dpl_1",
    domain: "vercel.app",
    key: "https://x.vercel.app/",
  },
  {
    vocabulary: "vercel",
    kind: "deployment_target",
    externalId: "o/r#main#production",
    domain: "vercel.com",
    key: "prj_1#main#production",
  },
  {
    vocabulary: "mcp",
    kind: "connection_health",
    externalId: "connection-1|ENG-1",
    domain: null,
    key: null,
  },
];

const journalSchema = z.object({ entries: z.array(z.object({ tag: z.string() })) });

/** The statements of the migrations before 0205, and those of 0205, as the migrator splits them. */
function readMigrations() {
  const journal = journalSchema.parse(
    JSON.parse(readFileSync(`${MIGRATIONS_FOLDER}/meta/_journal.json`, "utf8")),
  );

  const at = journal.entries.findIndex(({ tag }) => tag === MIGRATION);
  const migrations = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER });
  const facts = migrations[at];

  assert.ok(facts, `${MIGRATION} is in the journal`);

  return { earlier: migrations.slice(0, at).flatMap((each) => each.sql), facts: facts.sql };
}

const SKIP = dbBackedSkip("database");

describe("migration 0205 fact families (DB-backed)", { skip: SKIP }, () => {
  const database = `test_fact_migration_${randomUUID().replaceAll("-", "")}`;
  const userId = "test-fact-migration-user";
  let client: pg.Client;

  before(async () => {
    await db().execute(sql`create database ${sql.identifier(database)}`);
    const url = new URL(databaseEnv().DATABASE_URL); // drift-ok: the URL of a second database, not a skip guard
    url.pathname = `/${database}`;
    client = new pg.Client({ connectionString: url.href });
    await client.connect();
  });

  after(async () => {
    await client.end();
    await db().execute(sql`drop database if exists ${sql.identifier(database)} with (force)`);
    await closeConnections();
  });

  /** One transaction, as the migrator runs them. */
  async function run(statements: readonly string[]): Promise<void> {
    await client.query("begin");

    for (const statement of statements) await client.query(statement);
    await client.query("commit");
  }

  test("the SQL family key equals the TypeScript key for each kind", async () => {
    const { earlier, facts } = readMigrations();
    await run(earlier);
    await client.query(`insert into "user" (id, name, email) values ($1, 'Test User', $2)`, [
      userId,
      `${userId}@example.test`,
    ]);

    for (const [index, row] of ROWS.entries()) {
      await client.query(
        `insert into integration_objects
           (id, user_id, provider, kind, external_id, domain, key, source, state_category)
         values ($1, $2, $3, $4, $5, $6, $7, $8, 'active')`,
        [
          `iobj_${index}`,
          userId,
          row.vocabulary,
          row.kind,
          row.externalId,
          row.domain,
          row.key,
          row.vocabulary === "mcp" ? null : row.vocabulary,
        ],
      );
    }

    await run(facts);

    const migrated = await client.query<{ provider: string; kind: string; family_key: string }>(
      `select o.provider, o.kind, f.family_key
         from integration_objects o join observations f on f.id = o.state_fact_id`,
    );

    const keyOfKind = new Map(
      migrated.rows.map((row) => [`${row.provider}:${row.kind}`, row.family_key]),
    );

    assert.equal(keyOfKind.size, ROWS.length, "each row names its migrated fact");

    for (const row of ROWS) {
      const { familyKey } = rowIdentity(userId, row.vocabulary, {
        thing: parseStoredThingKey(row),
        kind: row.kind,
        externalId: row.externalId,
      });

      assert.equal(
        keyOfKind.get(`${row.vocabulary}:${row.kind}`),
        familyKey,
        `${row.vocabulary} ${row.kind}`,
      );
    }
  });
});
