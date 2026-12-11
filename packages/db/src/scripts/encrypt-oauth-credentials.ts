/**
 * Seals stored credential secrets again: `acv1` envelopes and envelopes under a previous key.
 * Each one is sealed again as `acv2` under `OAUTH_CREDENTIAL_KEK`, bound to its row (#1872).
 * Plaintext is sealed only with `--seal-plaintext`.
 *
 *   pnpm db:encrypt-credentials:check                    # report, write nothing
 *   pnpm db:encrypt-credentials                          # convert stale envelopes, then verify
 *   pnpm db:encrypt-credentials --seal-plaintext         # also seal plaintext, then verify
 *
 * The pass locks each row it reads, so a writer that runs the current code waits for it.
 * A person with write access to the database can plant a plaintext value, and the pass would
 * seal it as a valid one. So seal plaintext only when you know that each value is a real token
 * from before #453. Stop every server and worker first: an old process reads the tokens as
 * plaintext. See `docs/runbooks/oauth-credential-vault-rollout.md` and
 * `docs/runbooks/credential-key-rotation.md`.
 */
import { toMessage } from "@alfred/contracts";
import { closeConnections } from "../index";
import { encryptPersistedOAuthCredentials } from "../credential-vault-maintenance";

async function main() {
  const checkOnly = process.argv.includes("--check");
  const sealPlaintext = process.argv.includes("--seal-plaintext");
  const mode = checkOnly ? "check" : sealPlaintext ? "convert+plaintext" : "convert";
  console.log(`[encrypt-oauth-credentials] mode=${mode}`);

  const result = await encryptPersistedOAuthCredentials({ checkOnly, sealPlaintext });

  for (const report of result.tables) {
    console.log(
      `  ${report.table}: rows updated ${report.rowsUpdated}, plaintext ${report.plaintext}, stale ${report.stale}, unopenable ${report.unopenable}`,
    );
  }

  console.log(`  plaintext token fields remaining:  ${result.plaintextRemaining}`);
  console.log(`  stale envelopes remaining:         ${result.staleRemaining}`);
  console.log(`  unopenable token fields remaining: ${result.unopenableRemaining}`);

  if (result.plaintextRemaining > 0) {
    console.error(
      checkOnly || !sealPlaintext
        ? "  → plaintext remains. Only if each value is a real token from before #453: stop all writers, then run with --seal-plaintext. Otherwise clear the field."
        : "  → conversion did not reach zero. Do NOT start the application.",
    );
    process.exitCode = 1;

    return;
  }

  if (result.unopenableRemaining > 0) {
    // A key that is not in the ring, or a value at the wrong row. A conversion cannot fix it.
    console.error(
      "  → does not open with the key ring at its own row. Look for a call site that sealed with the wrong row, add the key that wrote it to OAUTH_CREDENTIAL_KEK_PREVIOUS, or clear the field. The pass leaves such a value in an MCP table. See docs/runbooks/credential-key-rotation.md.",
    );
    process.exitCode = 1;

    return;
  }

  if (result.staleRemaining > 0) {
    console.error(
      checkOnly
        ? "  → acv1 or previous-key envelopes remain. Run without --check to seal them again."
        : "  → the pass left stale envelopes. Do NOT remove a previous key.",
    );
    process.exitCode = 1;

    return;
  }

  console.log(
    "  → every persisted secret is sealed as acv2 under the current key, bound to its row.",
  );
}

try {
  await main();
} catch (err) {
  console.error(`[encrypt-oauth-credentials] failed: ${toMessage(err)}`);
  process.exitCode = 1;
} finally {
  await closeConnections();
}
