/**
 * API prices (USD per million tokens, Anthropic pricing 12/2026) and the
 * cost of one call from its usage block.
 */

import type { ApiUsage, CacheTtl } from "./types.js";

export interface ModelPrice {
  input: number;
  output: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  /** Long-context surcharge: all rates x factor above threshold prompt tokens */
  longContext?: { threshold: number; factor: number };
}

export const PRICES: Record<string, ModelPrice> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.1 },
  "claude-haiku-5-5": {
    input: 0.1, output: 0.5, cacheWrite5m: 0.125, cacheWrite1h: 0.2, cacheRead: 0.01,
    longContext: { threshold: 100_000, factor: 5 },
  },
  "claude-haiku-4-5": { input: 1, output: 5, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1 },
};

export interface CallCost {
  usd: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number };
  longContext: boolean;
}

const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * Cost of one API call. Cache writes without a 5m/1h split are booked at
 * the TTL the proxy requested (defaultTtl). The long-context surcharge is
 * applied to every rate - errs on the high side, which is the safe side for
 * a budget. Returns null for models without a price.
 */
export function callCost(model: string, usage: ApiUsage | undefined, defaultTtl: CacheTtl = "1h"): CallCost | null {
  const p = PRICES[model];
  if (!p) return null;
  const u = usage ?? {};
  const input = n(u.input_tokens);
  const output = n(u.output_tokens);
  const cacheRead = n(u.cache_read_input_tokens);
  const created = n(u.cache_creation_input_tokens);
  let cacheWrite5m = n(u.cache_creation?.ephemeral_5m_input_tokens);
  let cacheWrite1h = n(u.cache_creation?.ephemeral_1h_input_tokens);
  if (cacheWrite5m + cacheWrite1h === 0 && created > 0) {
    if (defaultTtl === "1h") cacheWrite1h = created;
    else cacheWrite5m = created;
  }
  const prompt = input + cacheRead + cacheWrite5m + cacheWrite1h;
  const longContext = !!p.longContext && prompt > p.longContext.threshold;
  const factor = longContext && p.longContext ? p.longContext.factor : 1;
  const usd =
    ((input * p.input +
      output * p.output +
      cacheRead * p.cacheRead +
      cacheWrite5m * p.cacheWrite5m +
      cacheWrite1h * p.cacheWrite1h) *
      factor) /
    1_000_000;
  return { usd, tokens: { input, output, cacheRead, cacheWrite5m, cacheWrite1h }, longContext };
}
