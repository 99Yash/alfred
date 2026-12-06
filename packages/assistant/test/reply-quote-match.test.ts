import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { factHoldsQuote } from "../src/reply-drafting/compose";

/**
 * The review model reads each fact escaped, so its quote can hold `&lt;` where the fact holds `<`.
 * The verifier decodes the quote and finds it in the original fact. Text that only the escape
 * adds cannot support a claim (#1950).
 */
describe("factHoldsQuote", () => {
  test("accepts a plain substring of the fact", () => {
    assert.equal(factHoldsQuote("The launch moves to Friday.", "moves to Friday"), true);
  });

  test("accepts an escaped quote that decodes to text in the fact", () => {
    assert.equal(factHoldsQuote("A & B", "&amp;"), true);
    assert.equal(factHoldsQuote("if a < b then stop", "a &lt; b"), true);
  });

  test("rejects text that only the escape adds", () => {
    assert.equal(factHoldsQuote("A & B", "amp"), false);
  });

  test("rejects a quote that decodes to blank text", () => {
    assert.equal(factHoldsQuote("A B", "&nbsp;"), false);
    assert.equal(factHoldsQuote("A B", "&#32;"), false);
  });
});
