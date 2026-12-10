import { hasUrlUserinfo } from "./hosted-endpoint";

/**
 * The values that code refuses in data that leaves Alfred (docs/theory/outbound-data.md rules 4
 * and 6). A secret here is proven by a checksum, a known prefix, or a fixed structure. A way to
 * reach a person is not proven: the phone patterns are narrow, but some IDs and counts match them
 * (outbound-data.md §5 lists the known cases). A private fact that needs judgement stays guidance
 * in the tool contract (rule 5).
 */

/** A way to reach a person. A search query refuses it; a fetched URL does not (rule 6). */
type ContactValue = "email_address" | "phone_number";

/** A secret or an account number that code can prove. Every outbound boundary refuses it. */
type ProvenSecret = "api_key" | "private_key" | "payment_card" | "iban" | "url_credentials";

export type OutboundValue = ContactValue | ProvenSecret;

/**
 * A search query that holds a value that code refuses. Nothing left Alfred. The message is the
 * fix hint, so that the model writes the query again (docs/theory/outbound-data.md rule 4).
 */
export interface WebSearchRefusal {
  readonly ok: false;
  readonly status: "private_value_in_query";
  readonly found: OutboundValue;
  readonly message: string;
}

/** The plain-language name of each value, for a fix hint. */
export const OUTBOUND_VALUE_NAMES = {
  email_address: "an email address",
  phone_number: "a phone number",
  api_key: "an API key or token",
  private_key: "a private key",
  payment_card: "a payment card number",
  iban: "a bank account number (IBAN)",
  url_credentials: "a URL with a user name or a password",
} as const satisfies Record<OutboundValue, string>;

/**
 * Tokens with a vendor prefix and a fixed charset and length (from the gitleaks default rules and
 * the GitHub secret-scanning patterns). The prefix makes a false match near zero.
 */
const API_KEY_PATTERNS: readonly RegExp[] = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b/,
  /\bgithub_pat_\w{82}\b/,
  /\bglpat-[\w-]{20,}/,
  /\bnpm_[A-Za-z0-9]{36}\b/,
  /\b(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}\b/,
  /\bsk-ant-[a-z]+\d{2}-[\w-]{80,}/,
  /\bsk-(?:proj|svcacct|admin)-[\w-]{20,}/,
  /\bsk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}\b/,
  /\b(?:sk|rk)_(?:live|test|prod)_[A-Za-z0-9]{10,99}\b/,
  /\bwhsec_[A-Za-z0-9]{32,}/,
  /\bxox[abeprs]-[A-Za-z0-9-]{10,}/,
  /\bxapp-\d-[A-Za-z0-9]+-\d+-[A-Za-z0-9]+/,
  /hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9+/]{43,56}/,
  /\blin_api_[A-Za-z0-9]{40}\b/,
  /\bntn_\d{11}[A-Za-z0-9]{35}\b/,
  /\bAIza[\w-]{35}(?![\w-])/,
  /\bya29\.[\w-]{20,}/,
  /\bGOCSPX-[\w-]{28}/,
  // A JWT: two base64url JSON objects (`{"` encodes as `ey`) and a signature.
  /\bey[\w-]{10,}\.ey[\w-]{10,}\.[\w-]{10,}/,
];

/** A PEM or a PGP private key header, in any case. */
const PRIVATE_KEY = /-----BEGIN[A-Z ]*PRIVATE KEY(?: BLOCK)?-----/i;

/** A URL with a scheme. `new URL` then decides if it carries user info. */
const URL_CANDIDATE = /(?<![a-z\d+.-])[a-z][a-z\d+.-]*:\/\/[^\s<>"'`]+/gi;

/**
 * A run of digit groups, with one or two separators between two groups. The card check reads
 * each window of whole groups, so a card after other digits (`2024 4111 1111 1111 1111`) is found.
 */
const DIGIT_RUN = /\d+(?:[\s._/+-]{1,2}\d+)*/g;

const CARD_LENGTH = { min: 13, max: 19 } as const;

/**
 * The brand prefix and length of each card network. A millisecond timestamp starts with `1`, so
 * no brand matches it (Presidio excludes `1\d{12}` for the same reason).
 */
const CARD_BRANDS: readonly { prefix: RegExp; lengths: readonly number[] }[] = [
  { prefix: /^4/, lengths: [13, 16, 19] },
  { prefix: /^(?:5[1-5]|2(?:2[2-9]|[3-6]\d|7[01]|720))/, lengths: [16] },
  { prefix: /^3[47]/, lengths: [15] },
  { prefix: /^6(?:011|5|4[4-9])/, lengths: [16, 19] },
];

/** A country code, two check digits, then 11 to 30 letters or digits, in groups of four or not. */
const IBAN_CANDIDATE = /\b[A-Z]{2}\d{2}(?: ?[A-Z\d]{4}){2,7}(?: ?[A-Z\d]{1,3})?\b/gi;

/**
 * An address in prose. The lookbehind skips a fediverse handle (`@name@host.social`) and a scoped
 * package (`@scope/pkg@next.js`); the lookahead skips an scp remote (`git@github.com:org/repo`).
 * The letter TLD skips a pinned package (`react@18.2.0`). URL user info is a secret, so
 * `findProvenSecret` reports it first.
 */
const EMAIL_IN_TEXT =
  /(?<![\p{L}\p{N}_.%+@/-])[\p{L}\p{N}_.%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?!:[\p{L}\p{N}_~/.-])(?![\p{L}\p{N}_-])/iu;

/**
 * A number in international form: `+`, then 8 to 15 digits with at most two of ` ().-` between
 * two digits. A date, a year, an incident ID, or a PR number has no leading `+`.
 */
const INTERNATIONAL_PHONE = /(?<![\w+])\+\d(?:[\s().-]{0,2}\d){7,14}(?!\d)/;

/**
 * The 3-3-4 grouping, as `(415) 555-0123`, `415-555-0123`, or `415.555.0123`. No date has this
 * grouping. The lookarounds skip the digits inside a longer ID (`INC-415-555-0123-7`).
 */
const GROUPED_PHONE = /(?<![\w#.+-])(?:\(\d{3}\) ?\d{3}[.-]|\d{3}([.-])\d{3}\1)\d{4}(?![\w-]|\.\d)/;

/**
 * A phone word, then 7 to 15 digits. `number` and `call` are not phone words, because "PR number
 * 1993" and "api call 1765324800" are not phone numbers. Each optional part ends in a character
 * that is not a space, so only one `\s*` can take a run of spaces, and the match time is linear.
 */
const LABELLED_PHONE =
  /\b(?:phone|tel|telephone|mobile|cell|whatsapp|sms|fax)\b\s*(?:(?:no\.?|#)\s*)?(?:[:.]\s*)?\+?\d(?:[\s().-]{0,2}\d){6,14}(?!\d)/i;

/** Zero-width characters that split a value but do not show. */
const INVISIBLE = /[­​-‍⁠﻿]/g;

/** Fullwidth digits and `＠` become ASCII, and an invisible character goes. */
function normalize(text: string): string {
  return text.normalize("NFKC").replace(INVISIBLE, "");
}

function passesLuhn(digits: string): boolean {
  let sum = 0;

  for (let i = 0; i < digits.length; i += 1) {
    let digit = Number(digits[digits.length - 1 - i]);

    if (i % 2 === 1) {
      digit *= 2;

      if (digit > 9) digit -= 9;
    }

    sum += digit;
  }

  return sum % 10 === 0;
}

function isPaymentCard(digits: string): boolean {
  return (
    CARD_BRANDS.some(
      (brand) => brand.prefix.test(digits) && brand.lengths.includes(digits.length),
    ) && passesLuhn(digits)
  );
}

/**
 * Each window of whole groups with a card length. A card group has at least three digits, so a
 * window stops at a short group, such as a part of a date or an IP address.
 */
function holdsPaymentCard(run: string): boolean {
  const groups = run.match(/\d+/g) ?? [];

  for (let start = 0; start < groups.length; start += 1) {
    let digits = "";

    for (const group of groups.slice(start)) {
      if (group.length < 3) break;
      digits += group;

      if (digits.length > CARD_LENGTH.max) break;

      if (digits.length >= CARD_LENGTH.min && isPaymentCard(digits)) return true;
    }
  }

  return false;
}

/** ISO 13616: move the first four characters to the end, letters to numbers, then mod 97 is 1. */
function passesIbanCheck(candidate: string): boolean {
  const compact = candidate.replace(/ /g, "").toUpperCase();

  if (compact.length < 15 || compact.length > 34) return false;
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  let remainder = 0;

  for (const char of rearranged) {
    const value = /\d/.test(char) ? char : String(char.charCodeAt(0) - 55);

    for (const digit of value) remainder = (remainder * 10 + Number(digit)) % 97;
  }

  return remainder === 1;
}

function holdsUrlUserinfo(candidate: string): boolean {
  try {
    return hasUrlUserinfo(new URL(candidate));
  } catch {
    return false;
  }
}

function someMatch(pattern: RegExp, text: string, accept: (match: string) => boolean): boolean {
  for (const match of text.matchAll(pattern)) {
    if (accept(match[0])) return true;
  }

  return false;
}

/** The first proven secret in the text, or null. */
export function findProvenSecret(raw: string): ProvenSecret | null {
  const text = normalize(raw);

  if (PRIVATE_KEY.test(text)) return "private_key";

  if (someMatch(URL_CANDIDATE, text, holdsUrlUserinfo)) return "url_credentials";

  if (API_KEY_PATTERNS.some((pattern) => pattern.test(text))) return "api_key";

  if (someMatch(DIGIT_RUN, text, holdsPaymentCard)) return "payment_card";

  if (someMatch(IBAN_CANDIDATE, text, passesIbanCheck)) return "iban";

  return null;
}

/** The first way to reach a person in the text, or null. */
export function findContactValue(raw: string): ContactValue | null {
  const text = normalize(raw);

  if (EMAIL_IN_TEXT.test(text)) return "email_address";

  if (INTERNATIONAL_PHONE.test(text) || GROUPED_PHONE.test(text) || LABELLED_PHONE.test(text)) {
    return "phone_number";
  }

  return null;
}
