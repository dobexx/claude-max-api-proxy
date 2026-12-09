import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatPromptSize } from "./routed.js";

describe("formatPromptSize", () => {
  it("sums uncached, cache read and cache write like prompt_tokens", () => {
    const line = formatPromptSize("abcdef1234567890", "acct1", {
      input_tokens: 3,
      cache_read_input_tokens: 120000,
      cache_creation_input_tokens: 4500,
      output_tokens: 10,
    });
    assert.equal(line, "[Usage] chat abcdef12 on acct1: prompt 124503 (cache read 120000, cache write 4500, uncached 3)");
  });

  it("works without chat key or account and ignores missing fields", () => {
    assert.equal(
      formatPromptSize(undefined, undefined, { input_tokens: 7, output_tokens: 0 }),
      "[Usage] request: prompt 7 (cache read 0, cache write 0, uncached 7)"
    );
  });

  it("returns nothing without usage", () => {
    assert.equal(formatPromptSize("k", "a", undefined), undefined);
  });
});
