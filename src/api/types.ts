/**
 * Types for the Anthropic Messages API (only what the proxy uses).
 */

export type CacheTtl = "5m" | "1h";

export interface CacheControl {
  type: "ephemeral";
  ttl?: CacheTtl;
}

export interface ApiTextBlock {
  type: "text";
  text: string;
  cache_control?: CacheControl;
}

export interface ApiImageBlock {
  type: "image";
  source: { type: "base64"; media_type: string; data: string } | { type: "url"; url: string };
  cache_control?: CacheControl;
}

export interface ApiToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
  cache_control?: CacheControl;
}

export interface ApiToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content: string;
  is_error?: boolean;
  cache_control?: CacheControl;
}

export interface ApiThinkingBlock {
  type: "thinking";
  thinking: string;
  signature: string;
}

export interface ApiRedactedThinkingBlock {
  type: "redacted_thinking";
  data: string;
}

export type ApiContentBlock =
  | ApiTextBlock
  | ApiImageBlock
  | ApiToolUseBlock
  | ApiToolResultBlock
  | ApiThinkingBlock
  | ApiRedactedThinkingBlock;

export interface ApiMessage {
  role: "user" | "assistant";
  content: ApiContentBlock[];
}

export interface ApiTool {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
}

export type ApiToolChoice =
  | { type: "auto" | "any" | "none" }
  | { type: "tool"; name: string };

export type ThinkingDisplay = "summarized" | "omitted";

export type ApiThinking =
  | {
      type: "adaptive";
      display?: ThinkingDisplay;
      block_binding?: { prefix_mismatch_behavior: "drop_block" };
    }
  | { type: "enabled"; budget_tokens: number };

export interface MessagesRequestBody {
  model: string;
  max_tokens: number;
  messages: ApiMessage[];
  system?: ApiTextBlock[];
  tools?: ApiTool[];
  tool_choice?: ApiToolChoice;
  thinking?: ApiThinking;
  output_config?: { effort: string };
  temperature?: number;
  /** Automatic caching: breakpoint on the last cacheable block */
  cache_control?: CacheControl;
  stream?: boolean;
}

/** Usage block of message_start / message_delta */
export interface ApiUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: {
    ephemeral_5m_input_tokens?: number;
    ephemeral_1h_input_tokens?: number;
  };
}
