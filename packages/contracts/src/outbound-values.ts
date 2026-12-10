/**
 * The values that code refuses in data that leaves Alfred (docs/theory/outbound-data.md rules 4
 * and 6). Each value here is proven by a checksum, a known prefix, or a fixed structure, so a
 * date, a year, an ID, a version, or a timestamp never matches it. A private fact that needs
 * judgement stays guidance in the tool contract (rule 5).
 */

/** A way to reach a person. A search query refuses it; a fetched URL does not (rule 6). */
export type ContactValue = "email_address" | "phone_number";

/** A secret or an account number that code can prove. Every outbound boundary refuses it. */
export type ProvenSecret = "api_key" | "private_key" | "payment_card" | "iban" | "url_credentials";

export type OutboundValue = ContactValue | ProvenSecret;

/** The plain-language name of each value, for a fix hint. */
export const OUTBOUND_VALUE_NAMES = {
  email_address: "an email address",
  phone_number: "a phone number",
  api_key: "an API key or token",
  private_key: "a private key",
  payment_card: "a payment card number",
  iban: "a bank account number (IBAN)",
  url_credentials: "a URL with a user name and a password",
} as const satisfies Record<OutboundValue, string>;

/**
 * Tokens with a vendor prefix and a fixed charset and length (from the gitleaks default rules).
 * The prefix makes a false match near zero.
 */
const API_KEY_PATTERNS: readonly RegExp[] = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b/,
  /\bgithub_pat_\w{82}\b/,
  /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}\b/,
  /\bsk-ant-[a-z]+\d{2}-[\w-]{80,}/,
  /\bsk-(?:proj|svcacct|admin)-[\w-]{20,}/,
  /\bsk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}\b/,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,99}\b/,
  /\bxox[abeprs]-[A-Za-z0-9-]{10,}/,
  /\bAIza[\w-]{35}(?![\w-])/,
  // A JWT: two base64url JSON objects (`{"` encodes as `ey`) and a signature.
  /\bey[\w-]{10,}\.ey[\w-]{10,}\.[\w-]{10,}/,
];

const PRIVATE_KEY = /-----BEGIN[A-Z ]*PRIVATE KEY-----/;

/** `scheme://user:password@host`. An email address cannot hold `://` before it. */
const URL_CREDENTIALS = /\b[a-z][a-z\d+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i;

/** 13 to 19 digits, with one space or dash allowed between digits. Luhn and the brand decide. */
const CARD_CANDIDATE = /(?<![\d-])\d(?:[ -]?\d){12,18}(?![\d-])/g;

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
const IBAN_CANDIDATE = /\b[A-Z]{2}\d{2}(?: ?[A-Z\d]{4}){2,7}(?: ?[A-Z\d]{1,3})?\b/g;

/**
 * An address in prose. The lookbehinds skip a fediverse handle (`@name@host.social`) and URL
 * userinfo (`ssh://git@host`); the lookahead skips an scp remote (`git@github.com:org/repo`).
 * The letter TLD skips a pinned package (`react@18.2.0`).
 */
const EMAIL_IN_TEXT =
  /(?<![\w.%+@-])(?<!:\/\/[\w.%+-]*)[\w.%+-]+@[a-z\d-]+(?:\.[a-z\d-]+)*\.[a-z]{2,}(?!:[\w~/.-])(?![\w-])/i;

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
 * 1993" and "api call 1765324800" are not phone numbers.
 */
const LABELLED_PHONE =
  /\b(?:phone|tel|telephone|mobile|cell|whatsapp|sms|fax)\b\s*(?:no\.?|#)?\s*[:.]?\s*\+?\d(?:[\s().-]{0,2}\d){6,14}(?!\d)/i;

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

function isPaymentCard(candidate: string): boolean {
  const digits = candidate.replace(/[ -]/g, "");

  return (
    CARD_BRANDS.some(
      (brand) => brand.prefix.test(digits) && brand.lengths.includes(digits.length),
    ) && passesLuhn(digits)
  );
}

/** ISO 13616: move the first four characters to the end, letters to numbers, then mod 97 is 1. */
function passesIbanCheck(candidate: string): boolean {
  const compact = candidate.replace(/ /g, "");

  if (compact.length < 15 || compact.length > 34) return false;
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  let remainder = 0;

  for (const char of rearranged) {
    const value = /\d/.test(char) ? char : String(char.charCodeAt(0) - 55);

    for (const digit of value) remainder = (remainder * 10 + Number(digit)) % 97;
  }

  return remainder === 1;
}

function someMatch(pattern: RegExp, text: string, accept: (match: string) => boolean): boolean {
  for (const match of text.matchAll(pattern)) {
    if (accept(match[0])) return true;
  }

  return false;
}

/** The first proven secret in the text, or null. */
export function findProvenSecret(text: string): ProvenSecret | null {
  if (PRIVATE_KEY.test(text)) return "private_key";

  if (URL_CREDENTIALS.test(text)) return "url_credentials";

  if (API_KEY_PATTERNS.some((pattern) => pattern.test(text))) return "api_key";

  if (someMatch(CARD_CANDIDATE, text, isPaymentCard)) return "payment_card";

  if (someMatch(IBAN_CANDIDATE, text, passesIbanCheck)) return "iban";

  return null;
}

/** The first way to reach a person in the text, or null. */
export function findContactValue(text: string): ContactValue | null {
  if (EMAIL_IN_TEXT.test(text)) return "email_address";

  if (INTERNATIONAL_PHONE.test(text) || GROUPED_PHONE.test(text) || LABELLED_PHONE.test(text)) {
    return "phone_number";
  }

  return null;
}
