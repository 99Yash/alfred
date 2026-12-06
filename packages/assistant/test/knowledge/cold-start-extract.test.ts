import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { citedUrls, supportingPages } from "../../src/knowledge/cold-start/extract";

/** Cold-start citation numbers map to the stored URLs of the run's citation list. */

describe("citedUrls", () => {
  const citations = [
    "https://example.com/about",
    "https://example.com/search?q=alfred&page=2",
    "https://example.org/profile",
  ];

  test("maps each number to its stored URL, counted from 1", () => {
    assert.deepEqual(citedUrls([3, 1], citations), [
      "https://example.org/profile",
      "https://example.com/about",
    ]);
  });

  test("returns a URL with `&` as stored, so the evidence check keeps it", () => {
    const urls = citedUrls([2], citations);

    assert.deepEqual(urls, ["https://example.com/search?q=alfred&page=2"]);
    assert.deepEqual(supportingPages(urls, citations), urls);
  });

  test("drops a number outside the list", () => {
    assert.deepEqual(citedUrls([0, 4, -1, 1.5, 2], citations), [
      "https://example.com/search?q=alfred&page=2",
    ]);
  });

  test("keeps one copy of a URL that two numbers name", () => {
    assert.deepEqual(citedUrls([1, 1], citations), ["https://example.com/about"]);
    assert.deepEqual(citedUrls([1, 2], ["https://a.example", "https://a.example"]), [
      "https://a.example",
    ]);
  });
});
