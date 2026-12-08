/**
 * An old tab on the new server (run-surface.md decision 16). A tab from before the rename parses a
 * tool name strictly, so a synced approval under a path fails its parse, and the scan drops it:
 * the run parks with no card. The pull must refuse the old version, so the tab reloads first.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { handlePull } from "../../src/sync/pull";
import { applyServerEnvFixtures } from "../support/server-env";

// `serverEnv()` memoizes, so seed first. The refusal returns before any read.
applyServerEnvFixtures();

/** The schema version of every tab from before the rename. */
const PRE_RENAME_SCHEMA_VERSION = "3";

describe("a tab from before the tool rename", () => {
  test("its pull gets VersionNotSupported, so it reloads before it reads a path", async () => {
    const response = await handlePull("user_old_tab", {
      pullVersion: 1,
      schemaVersion: PRE_RENAME_SCHEMA_VERSION,
      clientGroupID: "cg_old_tab",
      cookie: null,
    });

    assert.deepEqual(response, { error: "VersionNotSupported", versionType: "schema" });
  });
});
