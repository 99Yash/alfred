import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const FORMAT = {
  algorithm: "A256GCM",
  cipher: "aes-256-gcm",
  /** Its AAD holds the binding. `open` reads it. `seal` writes it in the next change (#1872). */
  prefix: "acv2",
  /** Its AAD has no binding. `seal` still writes it, so a process of the previous release opens each new value. */
  legacyPrefix: "acv1",
  keyBytes: 32,
  nonceBytes: 12,
  tagBytes: 16,
  kidBytes: 8,
  partCount: 9,
  separator: ".",
} as const;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

const ENVELOPE_FAMILY_PATTERN = /^acv\d+\./;

/** Reasons a persisted value is not openable. Never carries the value itself. */
export type CredentialVaultFailure =
  | "not_a_string"
  | "malformed_envelope"
  | "unsupported_version"
  | "unsupported_algorithm"
  | "unknown_key"
  | "authentication_failed"
  | "already_sealed"
  | "invalid_key_length"
  | "missing_binding"
  | "plaintext_remaining"
  | "unopenable_remaining";

/** `detail` must never hold a secret. */
export class CredentialVaultError extends Error {
  readonly failure: CredentialVaultFailure;

  constructor(failure: CredentialVaultFailure, detail?: string) {
    super(`[credential-vault] ${failure}${detail ? `: ${detail}` : ""}`);
    this.name = "CredentialVaultError";
    this.failure = failure;
  }
}

declare const sealedCredentialSecret: unique symbol;

/**
 * A sealed token. It is a string at runtime but typed as a symbol,
 * so it cannot reach a provider without `CredentialVault.open`.
 */
export type SealedCredentialSecret = symbol & {
  readonly [sealedCredentialSecret]: true;
};

declare const credentialBindingBrand: unique symbol;

/**
 * The place of one sealed value: table, column, row id, and owner. An `acv2` envelope
 * authenticates it, so a value copied to another row, column, or user does not open.
 * Make it with `credentialBinding` in `credential-vault.ts`, from the Drizzle column.
 */
export interface CredentialBinding {
  readonly table: string;
  readonly column: string;
  readonly rowId: string;
  readonly userId: string;
  readonly [credentialBindingBrand]: true;
}

type CredentialPlace = Omit<CredentialBinding, typeof credentialBindingBrand>;

/** Each part is set. This guard is the only claim that a place is a {@link CredentialBinding}. */
function isCompletePlace(place: CredentialPlace): place is CredentialBinding {
  return [place.table, place.column, place.rowId, place.userId].every((part) => part.length > 0);
}

/** The one mint of {@link CredentialBinding}. `credential-vault.ts` supplies the names from the schema. */
export function bindCredential(place: CredentialPlace): CredentialBinding {
  const binding = {
    table: place.table,
    column: place.column,
    rowId: place.rowId,
    userId: place.userId,
  };

  if (!isCompletePlace(binding)) throw new CredentialVaultError("missing_binding");

  return binding;
}

/** Keys of the vault. `seal` uses `current`. `open` takes any key in the ring, found by key id. */
export interface CredentialKeyRing {
  readonly current: Uint8Array;
  readonly previous?: readonly Uint8Array[];
}

export interface CredentialVault {
  seal(plaintext: string, binding: CredentialBinding): SealedCredentialSecret;
  open(persisted: unknown, binding: CredentialBinding): string;
  /** Marker test only. It does not prove version, format, key, or authenticity. */
  isSealed(persisted: unknown): persisted is SealedCredentialSecret;
  /**
   * Format test only: the envelope is the current version under the current key. `false` means
   * the re-seal pass must write it again. It does not prove that the envelope opens.
   */
  isCurrent(persisted: SealedCredentialSecret): boolean;
}

function encode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/**
 * The one mint of the opaque type. The envelope-family guard is the only claim that a string
 * is a `SealedCredentialSecret`, so the mint goes through it too. The parameter is `unknown`
 * because a guard cannot narrow a declared `string` to a symbol type.
 */
function toSealedEnvelope(joined: unknown): SealedCredentialSecret {
  if (!belongsToEnvelopeFamily(joined)) throw new CredentialVaultError("malformed_envelope");

  return joined;
}

/** Decode strictly because Node's base64url decoder ignores invalid bytes. */
function decode(part: string, expectedBytes?: number): Buffer {
  if (!BASE64URL_PATTERN.test(part)) throw new CredentialVaultError("malformed_envelope");
  const bytes = Buffer.from(part, "base64url");

  if (encode(bytes) !== part || (expectedBytes !== undefined && bytes.length !== expectedBytes)) {
    throw new CredentialVaultError("malformed_envelope");
  }

  return bytes;
}

function keyId(key: Uint8Array): string {
  return encode(createHash("sha256").update(key).digest().subarray(0, FORMAT.kidBytes));
}

type EnvelopePrefix = typeof FORMAT.prefix | typeof FORMAT.legacyPrefix;

/**
 * `acv1` binds only the key id and the role. `acv2` also binds the place. A JSON array keeps
 * the parts apart, so no id that holds a separator can make two places read the same.
 */
function additionalData(
  prefix: EnvelopePrefix,
  kid: string,
  role: "dek" | "payload",
  binding: CredentialBinding,
): Buffer {
  if (prefix === FORMAT.legacyPrefix) {
    return Buffer.from([prefix, FORMAT.algorithm, kid, role].join(FORMAT.separator), "utf8");
  }

  return Buffer.from(
    JSON.stringify([
      prefix,
      FORMAT.algorithm,
      kid,
      role,
      binding.table,
      binding.column,
      binding.rowId,
      binding.userId,
    ]),
    "utf8",
  );
}

/**
 * The version `seal` writes. It stays `acv1` until each running process opens `acv2`: in a
 * deploy, the old process still runs, and it cannot open an `acv2` value (#1872).
 */
const SEAL_PREFIX = FORMAT.legacyPrefix;

function isEnvelopePrefix(value: string | undefined): value is EnvelopePrefix {
  return value === FORMAT.prefix || value === FORMAT.legacyPrefix;
}

function toKey(raw: Uint8Array): Buffer {
  if (raw.length !== FORMAT.keyBytes) {
    throw new CredentialVaultError("invalid_key_length");
  }

  return Buffer.from(raw);
}

/**
 * Matches any `acv<N>.` version, so a damaged or future envelope is never sealed again as plaintext.
 * This predicate is where a runtime string becomes the symbol-typed brand.
 */
function belongsToEnvelopeFamily(persisted: unknown): persisted is SealedCredentialSecret {
  return typeof persisted === "string" && ENVELOPE_FAMILY_PATTERN.test(persisted);
}

/** AES-256-GCM envelope vault. `credential-vault.ts` supplies the production keys. */
// oxlint-disable-next-line alfred/no-exported-hasher -- digests the raw key bytes into a key id; the parameter is a 32-byte key, never text, and `@alfred/db/credential-envelope` is blocked in package exports
export function createCredentialVault(keys: CredentialKeyRing): CredentialVault {
  const key = toKey(keys.current);
  const kid = keyId(key);
  const ring = new Map<string, Buffer>([[kid, key]]);

  for (const previous of keys.previous ?? []) {
    const previousKey = toKey(previous);
    const previousKid = keyId(previousKey);

    if (!ring.has(previousKid)) ring.set(previousKid, previousKey);
  }

  function seal(plaintext: string, binding: CredentialBinding): SealedCredentialSecret {
    if (belongsToEnvelopeFamily(plaintext)) {
      throw new CredentialVaultError("already_sealed");
    }

    const dek = randomBytes(FORMAT.keyBytes);

    try {
      const wrapNonce = randomBytes(FORMAT.nonceBytes);
      const wrapper = createCipheriv(FORMAT.cipher, key, wrapNonce);
      wrapper.setAAD(additionalData(SEAL_PREFIX, kid, "dek", binding));
      const wrappedDek = Buffer.concat([wrapper.update(dek), wrapper.final()]);
      const wrapTag = wrapper.getAuthTag();

      const nonce = randomBytes(FORMAT.nonceBytes);
      const cipher = createCipheriv(FORMAT.cipher, dek, nonce);
      cipher.setAAD(additionalData(SEAL_PREFIX, kid, "payload", binding));
      const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();

      return toSealedEnvelope(
        [
          SEAL_PREFIX,
          FORMAT.algorithm,
          kid,
          encode(wrapNonce),
          encode(wrappedDek),
          encode(wrapTag),
          encode(nonce),
          encode(ciphertext),
          encode(tag),
        ].join(FORMAT.separator),
      );
    } finally {
      dek.fill(0);
    }
  }

  function open(persisted: unknown, binding: CredentialBinding): string {
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a persisted column value is unknown until checked; a non-string is a typed vault error, not a parse.
    if (typeof persisted !== "string") throw new CredentialVaultError("not_a_string");
    const parts = persisted.split(FORMAT.separator);

    if (parts.length !== FORMAT.partCount) {
      throw new CredentialVaultError("malformed_envelope");
    }

    const [
      prefix,
      algorithm,
      envelopeKid,
      rawWrapNonce,
      rawWrappedDek,
      rawWrapTag,
      rawNonce,
      rawCiphertext,
      rawTag,
    ] = parts;

    if (!isEnvelopePrefix(prefix)) throw new CredentialVaultError("unsupported_version");

    if (algorithm !== FORMAT.algorithm) {
      throw new CredentialVaultError("unsupported_algorithm");
    }

    if (
      envelopeKid === undefined ||
      rawWrapNonce === undefined ||
      rawWrappedDek === undefined ||
      rawWrapTag === undefined ||
      rawNonce === undefined ||
      rawCiphertext === undefined ||
      rawTag === undefined
    ) {
      throw new CredentialVaultError("malformed_envelope");
    }

    decode(envelopeKid, FORMAT.kidBytes);
    const envelopeKey = ring.get(envelopeKid);

    if (envelopeKey === undefined) throw new CredentialVaultError("unknown_key");

    const wrapNonce = decode(rawWrapNonce, FORMAT.nonceBytes);
    const wrappedDek = decode(rawWrappedDek, FORMAT.keyBytes);
    const wrapTag = decode(rawWrapTag, FORMAT.tagBytes);
    const nonce = decode(rawNonce, FORMAT.nonceBytes);
    const ciphertext = decode(rawCiphertext);
    const tag = decode(rawTag, FORMAT.tagBytes);

    let dek: Buffer | undefined;

    try {
      const unwrapper = createDecipheriv(FORMAT.cipher, envelopeKey, wrapNonce);
      unwrapper.setAAD(additionalData(prefix, envelopeKid, "dek", binding));
      unwrapper.setAuthTag(wrapTag);
      dek = Buffer.concat([unwrapper.update(wrappedDek), unwrapper.final()]);

      if (dek.length !== FORMAT.keyBytes) {
        throw new CredentialVaultError("malformed_envelope");
      }

      const decipher = createDecipheriv(FORMAT.cipher, dek, nonce);
      decipher.setAAD(additionalData(prefix, envelopeKid, "payload", binding));
      decipher.setAuthTag(tag);

      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    } catch (error) {
      if (error instanceof CredentialVaultError) throw error;
      throw new CredentialVaultError("authentication_failed");
    } finally {
      dek?.fill(0);
    }
  }

  function isCurrent(persisted: SealedCredentialSecret): boolean {
    const [prefix, algorithm, envelopeKid] = String(persisted).split(FORMAT.separator);

    return prefix === SEAL_PREFIX && algorithm === FORMAT.algorithm && envelopeKid === kid;
  }

  return {
    seal,
    open,
    isSealed: belongsToEnvelopeFamily,
    isCurrent,
  };
}
