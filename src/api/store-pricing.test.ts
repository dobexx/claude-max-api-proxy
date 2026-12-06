/**
 * ThinkingStore (TTL, limits, matching) and pricing.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ThinkingStore } from "./thinking-store.js";
import { callCost } from "./pricing.js";
import type { ApiContentBlock } from "./types.js";

const withThinking = (id: string, text = "Antwort"): ApiContentBlock[] => [
  { type: "thinking", thinking: "...", signature: `sig-${id}` },
  { type: "text", text },
  { type: "tool_use", id, name: "f", input: {} },
];

describe("ThinkingStore", () => {
  it("keeps only content with thinking; matches all tool ids; returns copies", () => {
    const s = new ThinkingStore();
    s.remember([{ type: "text", text: "ohne Denken" }]);
    assert.equal(s.size, 0);
    s.remember(withThinking("a"));
    assert.equal(s.size, 1);
    assert.equal(s.forToolCalls(["a", "b"]), undefined);
    const got = s.forToolCalls(["a"])!;
    (got[0] as { signature: string }).signature = "changed";
    assert.equal((s.forToolCalls(["a"])![0] as { signature: string }).signature, "sig-a");
    // a tool turn is never returned for a text-only lookup
    assert.equal(s.forText("Antwort"), undefined);
  });

  it("text lookup ignores whitespace differences", () => {
    const s = new ThinkingStore();
    s.remember([{ type: "thinking", thinking: "t", signature: "x" }, { type: "text", text: "Zeile 1\n\nZeile 2" }]);
    assert.ok(s.forText("  Zeile 1 Zeile 2\n"));
    assert.equal(s.forText("Zeile 1"), undefined);
  });

  it("TTL expires, a hit refreshes it", () => {
    let now = 0;
    const s = new ThinkingStore({ ttlMs: 1000, now: () => now });
    s.remember(withThinking("a"));
    s.remember(withThinking("b"));
    now = 900;
    assert.ok(s.forToolCalls(["a"]));
    now = 1500;
    assert.ok(s.forToolCalls(["a"]));
    assert.equal(s.forToolCalls(["b"]), undefined);
  });

  it("bounded by entries and bytes, oldest first", () => {
    const s = new ThinkingStore({ maxEntries: 2 });
    s.remember(withThinking("a"));
    s.remember(withThinking("b"));
    s.remember(withThinking("c"));
    assert.equal(s.size, 2);
    assert.equal(s.forToolCalls(["a"]), undefined);
    const small = new ThinkingStore({ maxBytes: 400 });
    small.remember(withThinking("a", "x".repeat(150)));
    small.remember(withThinking("b", "y".repeat(150)));
    assert.equal(small.size, 1);
    assert.ok(small.forToolCalls(["b"]));
  });
});

describe("pricing", () => {
  const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

  it("Opus 5.5: input, output, cache read and 1h writes", () => {
    const c = callCost("claude-opus-5-5", {
      input_tokens: 1000,
      output_tokens: 500,
      cache_read_input_tokens: 100_000,
      cache_creation_input_tokens: 2000,
      cache_creation: { ephemeral_1h_input_tokens: 2000 },
    })!;
    close(c.usd, (1000 * 4 + 500 * 20 + 100_000 * 0.2 + 2000 * 8) / 1e6);
  });

  it("cache writes without split are booked at the requested TTL", () => {
    close(callCost("claude-sonnet-5-5", { cache_creation_input_tokens: 1_000_000 }, "5m")!.usd, 2.5);
    close(callCost("claude-sonnet-5-5", { cache_creation_input_tokens: 1_000_000 })!.usd, 4);
  });

  it("Haiku 5.5: x5 above 100k prompt tokens; unknown model -> null", () => {
    const small = callCost("claude-haiku-5-5", { input_tokens: 100_000, output_tokens: 1000 })!;
    assert.equal(small.longContext, false);
    close(small.usd, (100_000 * 0.1 + 1000 * 0.5) / 1e6);
    const big = callCost("claude-haiku-5-5", { input_tokens: 1000, cache_read_input_tokens: 100_000 })!;
    assert.equal(big.longContext, true);
    close(big.usd, ((1000 * 0.1 + 100_000 * 0.01) * 5) / 1e6);
    assert.equal(callCost("claude-opus-4-6", { input_tokens: 1 }), null);
  });
});
