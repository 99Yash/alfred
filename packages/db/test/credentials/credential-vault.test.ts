/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-assignment -- this file sits in the tsconfig.test.json typecheck baseline: it reads a SealedCredentialSecret as a string, so the type-aware rules read compiler error types. Delete this line with the baseline entry. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";

import { toDisplayText } from "@alfred/contracts";

import {
  createCredentialVault,
  credentialBinding,
  CredentialVaultError,
} from "@alfred/db/credential-vault";
import { integrationCredentials } from "@alfred/db/schemas";
import type { CredentialVaultFailure } from "../../src/credential-envelope";

/** Keys are injected, so no `OAUTH_CREDENTIAL_KEK`, database, or network is needed. */

const KEY = randomBytes(32);

const OTHER_KEY = randomBytes(32);

const vault = createCredentialVault({ current: KEY });

/** The place every envelope in this file is sealed to and opened at. */
const PLACE = credentialBinding(integrationCredentials.accessToken, {
  id: "intc_test",
  userId: "user_test",
});

/** Assert a call fails with a specific redacted failure kind. */
function assertFailure(fn: () => unknown, failure: CredentialVaultFailure, secret?: string): void {
  try {
    fn();
  } catch (err) {
    assert.ok(
      err instanceof CredentialVaultError,
      `expected CredentialVaultError, got ${String(err)}`,
    );
    assert.equal(err.failure, failure);

    if (secret !== undefined) {
      assert.ok(
        !err.message.includes(secret),
        "the error message must never quote the value it rejected",
      );
    }

    return;
  }

  assert.fail(`expected ${failure}`);
}

/** Swap one part of the dot-separated envelope. */
function replacePart(envelope: string, index: number, value: string): string {
  const parts = envelope.split(".");
  parts[index] = value;

  return parts.join(".");
}

/** Flip a bit inside a base64url part so it decodes to the same length. */
function corruptPart(envelope: string, index: number): string {
  const parts = envelope.split(".");
  const bytes = Buffer.from(parts[index] ?? "", "base64url");
  assert.ok(bytes.length > 0, "cannot corrupt an empty part");
  bytes[0] ^= 0xff;

  return replacePart(envelope, index, bytes.toString("base64url"));
}

const PART = {
  prefix: 0,
  algorithm: 1,
  kid: 2,
  wrapNonce: 3,
  wrappedDek: 4,
  wrapTag: 5,
  nonce: 6,
  ciphertext: 7,
  tag: 8,
} as const;

describe("credential vault: key construction", () => {
  test("rejects a key that is not 32 bytes", () => {
    for (const length of [0, 16, 31, 33, 64]) {
      assertFailure(
        () => createCredentialVault({ current: randomBytes(length) }),
        "invalid_key_length",
      );
    }
  });
});

describe("credential vault: round trip", () => {
  test("recovers the exact plaintext for empty, short, and large tokens", () => {
    const cases = [
      "",
      "x",
      "ya29.a0AfH6SMBshortish-google-token",
      "gho_" + "a".repeat(36),
      // Refresh tokens and id_tokens are the long end of the real range.
      "eyJhbGciOiJSUzI1NiJ9." + "b".repeat(4096) + ".sig",
      // Multi-byte input must survive the utf8 round trip.
      "tökén-🔐-値",
    ];

    for (const plaintext of cases) {
      assert.equal(vault.open(vault.seal(plaintext, PLACE), PLACE), plaintext);
    }
  });

  test("two seals of one plaintext differ", () => {
    const plaintext = "ya29.identical-input";
    const first = vault.seal(plaintext, PLACE);
    const second = vault.seal(plaintext, PLACE);
    assert.notEqual(first, second, "a deterministic envelope would leak equality of tokens");
    assert.equal(vault.open(first, PLACE), plaintext);
    assert.equal(vault.open(second, PLACE), plaintext);
  });

  test("the serialized envelope holds neither the plaintext nor a readable key", () => {
    const plaintext = "ya29.super-secret-access-token";
    const envelope = vault.seal(plaintext, PLACE);
    assert.ok(!envelope.includes(plaintext));
    assert.ok(!envelope.includes("super-secret"));
    // The kid is a truncated KEK hash, so the KEK must not appear in the envelope.
    assert.ok(!envelope.includes(KEY.toString("base64url")));
  });

  test("the envelope declares its version and algorithm", () => {
    const parts = vault.seal("token", PLACE).split(".");
    assert.equal(parts.length, 9);
    assert.equal(parts[PART.prefix], "acv1");
    assert.equal(parts[PART.algorithm], "A256GCM");
  });

  test("seal refuses current, future, and damaged envelope-family values", () => {
    const envelope = vault.seal("token", PLACE);
    assertFailure(() => vault.seal(envelope, PLACE), "already_sealed");
    assertFailure(
      () => vault.seal(`acv3.${envelope.split(".").slice(1).join(".")}`, PLACE),
      "already_sealed",
    );
    assertFailure(
      () => vault.seal(`acv0.${envelope.split(".").slice(1).join(".")}`, PLACE),
      "already_sealed",
    );
    assertFailure(() => vault.seal("acv1.damaged", PLACE), "already_sealed");
  });
});

describe("credential vault: open fails closed", () => {
  const envelope = vault.seal("ya29.the-real-token", PLACE);

  test("rejects plaintext", () => {
    // A row the backfill missed must throw, not pass the token through.
    assertFailure(() => vault.open("ya29.plain-token", PLACE), "malformed_envelope");
    assertFailure(() => vault.open("", PLACE), "malformed_envelope");
  });

  test("rejects non-strings", () => {
    for (const value of [null, undefined, 42, {}, [], Buffer.from("x")]) {
      assertFailure(() => vault.open(value, PLACE), "not_a_string");
    }
  });

  test("rejects a wrong part count", () => {
    assertFailure(() => vault.open(`${String(envelope)}.extra`, PLACE), "malformed_envelope");
    assertFailure(
      () => vault.open(envelope.split(".").slice(0, 8).join("."), PLACE),
      "malformed_envelope",
    );
  });

  test("rejects an unsupported version or algorithm", () => {
    assertFailure(
      () => vault.open(replacePart(envelope, PART.prefix, "acv3"), PLACE),
      "unsupported_version",
    );
    assertFailure(
      () => vault.open(replacePart(envelope, PART.algorithm, "A128GCM"), PLACE),
      "unsupported_algorithm",
    );
  });

  test("rejects a wrong key", () => {
    const other = createCredentialVault({ current: OTHER_KEY });
    // The kid comes from the KEK, so a foreign key gets its own error, not a tag failure.
    assertFailure(() => other.open(envelope, PLACE), "unknown_key");
    assert.equal(other.open(other.seal("mine", PLACE), PLACE), "mine");
  });

  test("rejects a tampered wrapped DEK, payload, nonce, or tag", () => {
    for (const part of [
      PART.wrappedDek,
      PART.wrapTag,
      PART.wrapNonce,
      PART.ciphertext,
      PART.tag,
      PART.nonce,
    ]) {
      assertFailure(() => vault.open(corruptPart(envelope, part), PLACE), "authentication_failed");
    }
  });

  test("rejects a tampered key id", () => {
    assertFailure(() => vault.open(corruptPart(envelope, PART.kid), PLACE), "unknown_key");
  });

  test("rejects truncated fixed-width fields", () => {
    for (const part of [
      PART.kid,
      PART.wrapNonce,
      PART.wrappedDek,
      PART.wrapTag,
      PART.nonce,
      PART.tag,
    ]) {
      const parts = envelope.split(".");
      const truncated = Buffer.from(parts[part] ?? "", "base64url").subarray(0, 4);
      assertFailure(
        () => vault.open(replacePart(envelope, part, truncated.toString("base64url")), PLACE),
        "malformed_envelope",
      );
    }
  });

  test("rejects malformed base64", () => {
    for (const bad of ["not base64!", "++//==", "%%%%"]) {
      assertFailure(
        () => vault.open(replacePart(envelope, PART.ciphertext, bad), PLACE),
        "malformed_envelope",
      );
    }
  });

  test("never quotes the rejected value", () => {
    const secret = "ya29.leaked-into-a-log-line";
    assertFailure(() => vault.open(secret, PLACE), "malformed_envelope", secret);
  });

  test("cross-role substitution fails", () => {
    // Distinct AAD stops the DEK and payload being swapped.
    const parts = envelope.split(".");
    const swapped = [...parts];
    swapped[PART.wrapNonce] = parts[PART.nonce] ?? "";
    swapped[PART.nonce] = parts[PART.wrapNonce] ?? "";
    assertFailure(() => vault.open(swapped.join("."), PLACE), "authentication_failed");
  });
});

describe("credential vault: isSealed", () => {
  test("recognizes the envelope family without claiming it is openable", () => {
    assert.equal(vault.isSealed(vault.seal("token", PLACE)), true);
    // A shape check, not an authorization check.
    assert.equal(
      vault.isSealed(createCredentialVault({ current: OTHER_KEY }).seal("token", PLACE)),
      true,
    );
    assert.equal(vault.isSealed("acv1.A256GCM.short.a.b.c.d.e.f"), true);
    assert.equal(
      vault.isSealed(`acv2.A256GCM.${vault.seal("t", PLACE).split(".").slice(2).join(".")}`),
      true,
    );
    assert.equal(vault.isSealed("acv0.damaged"), true);

    for (const value of [
      "ya29.plain-token",
      "",
      null,
      undefined,
      42,
      {},
      // A JWT is the closest real token shape; it must not read as sealed.
      "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.signature",
    ]) {
      assert.equal(vault.isSealed(value), false, `isSealed should reject ${toDisplayText(value)}`);
    }
  });
});
