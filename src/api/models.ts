/**
 * Models reachable through API accounts and their capabilities
 * (Anthropic docs, 12/2026).
 */

export interface ApiModelInfo {
  id: string;
  family: "opus" | "sonnet" | "haiku";
  /** Synchronous Messages API output limit */
  maxOutput: number;
  /**
   * adaptive: thinking {type: adaptive} + output_config.effort (5.5 models;
   *           type "enabled" is rejected with 400)
   * budget:   thinking {type: enabled, budget_tokens} (Haiku 4.5)
   */
  thinking: "adaptive" | "budget";
  /** tool_choice any/tool - rejected with 400 by Opus/Sonnet 5.5 */
  forcedToolsAllowed: boolean;
  /** Shortest cacheable prefix */
  minCacheTokens: number;
}

const MODELS: Record<string, ApiModelInfo> = {
  "claude-opus-5-5": { id: "claude-opus-5-5", family: "opus", maxOutput: 128_000, thinking: "adaptive", forcedToolsAllowed: false, minCacheTokens: 512 },
  "claude-sonnet-5-5": { id: "claude-sonnet-5-5", family: "sonnet", maxOutput: 128_000, thinking: "adaptive", forcedToolsAllowed: false, minCacheTokens: 512 },
  "claude-haiku-5-5": { id: "claude-haiku-5-5", family: "haiku", maxOutput: 128_000, thinking: "adaptive", forcedToolsAllowed: true, minCacheTokens: 512 },
  "claude-haiku-4-5": { id: "claude-haiku-4-5", family: "haiku", maxOutput: 64_000, thinking: "budget", forcedToolsAllowed: true, minCacheTokens: 4096 },
};

/** Model per family when the client names an older or unknown version (like the CLI aliases) */
const FAMILY_DEFAULT: Record<ApiModelInfo["family"], string> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
};

export function apiModelIds(): string[] {
  return Object.keys(MODELS);
}

/**
 * Map a client model name to an API model. Exact IDs (also with a date
 * suffix or a provider prefix) are honored; other versions and the bare
 * aliases go to the family's 5.5 model; unknown names to Opus 5.5 - the same
 * default as the CLI path.
 */
export function resolveApiModel(requested: string | undefined): ApiModelInfo {
  const name = (requested || "").trim().toLowerCase().replace(/^(?:claude-code-cli|claude-max)\//, "");
  const m = name.match(/claude-(opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?!\d)/);
  if (m) {
    const id = m[3] ? `claude-${m[1]}-${m[2]}-${m[3]}` : `claude-${m[1]}-${m[2]}`;
    return MODELS[id] ?? MODELS[FAMILY_DEFAULT[m[1] as ApiModelInfo["family"]]];
  }
  for (const family of ["opus", "sonnet", "haiku"] as const) {
    if (name === family || name.startsWith(`${family}-`)) return MODELS[FAMILY_DEFAULT[family]];
  }
  return MODELS[FAMILY_DEFAULT.opus];
}
