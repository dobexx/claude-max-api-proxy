/**
 * OpenAI chat request -> Anthropic Messages API request.
 *
 * Caching: the system prompt carries an explicit breakpoint, the request a
 * top-level cache_control (automatic caching: breakpoint on the last
 * cacheable block, moving forward with the conversation). TTL from
 * API_CACHE_TTL, default 1h - a chat paused for more than 5 minutes would
 * otherwise rewrite its whole history into the cache on the next message.
 *
 * Thinking: never changed by the proxy on its own (a change invalidates the
 * cache). 5.5 models: adaptive + output_config.effort from the client's
 * reasoning_effort; Haiku 4.5: budget_tokens, only when the client asks for
 * an effort. Thinking blocks of earlier turns come from the ThinkingStore.
 */

import type { OpenAIChatMessage, OpenAIChatRequest, OpenAIContentBlock, OpenAIToolDefinition } from "../types/openai.js";
import { extractEffort, extractSystemPrompt, extractText, type ClaudeEffort } from "../adapter/openai-to-cli.js";
import { sniffImageType } from "../subprocess/manager.js";
import { errorBody, type CliErrorInfo } from "../server/errors.js";
import { resolveApiModel, type ApiModelInfo } from "./models.js";
import type { ThinkingStore } from "./thinking-store.js";
import type {
  ApiContentBlock,
  ApiMessage,
  ApiThinking,
  ApiTool,
  ApiToolChoice,
  ApiToolResultBlock,
  CacheControl,
  CacheTtl,
  MessagesRequestBody,
  ThinkingDisplay,
} from "./types.js";

export const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";
export const CACHE_TTL_BETA = "extended-cache-ttl-2025-04-11";

/** Thinking budget per effort for budget-thinking models (Haiku 4.5) */
const BUDGETS: Record<ClaudeEffort, number> = { low: 2048, medium: 8192, high: 16384, xhigh: 32000, max: 48000 };

export function getCacheTtl(): CacheTtl {
  return (process.env.API_CACHE_TTL ?? "").trim().toLowerCase() === "5m" ? "5m" : "1h";
}

/** THINKING_DISPLAY as for the CLI: summarized (default) | omitted | off (API default) */
export function getThinkingDisplay(): ThinkingDisplay | undefined {
  const raw = (process.env.THINKING_DISPLAY ?? "summarized").trim().toLowerCase();
  if (raw === "omitted") return "omitted";
  if (raw === "summarized") return "summarized";
  return undefined;
}

/**
 * Default max_tokens (API_MAX_TOKENS, default 32000). Not the model maximum:
 * output rate limits are estimated from max_tokens when a request starts.
 */
function defaultMaxTokens(): number {
  const v = Number(process.env.API_MAX_TOKENS);
  return Number.isInteger(v) && v > 0 ? v : 32_000;
}

export class RequestConversionError extends Error {
  readonly info: CliErrorInfo;
  constructor(message: string) {
    super(message);
    this.info = { status: 400, body: errorBody(message, "invalid_request_error", null) };
  }
}

export interface BuildOptions {
  store?: ThinkingStore;
  /** Store scope (API account): signatures belong to one organization */
  scope?: string;
}

export interface BuiltRequest {
  body: MessagesRequestBody;
  /** anthropic-beta values */
  betas: string[];
  model: ApiModelInfo;
  /** API tool name -> client tool name (only where they differ) */
  toolNames: Map<string, string>;
  cacheTtl: CacheTtl;
  /** Adjustments made on the way (for the log, no content) */
  notes: string[];
}

// ---------------------------------------------------------------- tools

const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function sanitizeToolName(name: string): string {
  if (TOOL_NAME_RE.test(name)) return name;
  return (name || "tool").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "tool";
}

/** Client tool names -> valid, unique API tool names and back */
class ToolNames {
  readonly toApi = new Map<string, string>();
  readonly toClient = new Map<string, string>();

  constructor(tools: OpenAIToolDefinition[]) {
    for (const t of tools) {
      const name = t.function?.name || "";
      if (this.toApi.has(name)) continue;
      let api = sanitizeToolName(name);
      for (let i = 2; this.toClient.has(api); i++) api = `${sanitizeToolName(name).slice(0, 60)}_${i}`;
      this.toApi.set(name, api);
      this.toClient.set(api, name);
    }
  }

  api(name: string): string {
    return this.toApi.get(name) ?? sanitizeToolName(name);
  }

  /** Only the renamed ones - the stream translates these back */
  renamed(): Map<string, string> {
    return new Map([...this.toClient].filter(([api, client]) => api !== client));
  }
}

function convertTools(tools: OpenAIToolDefinition[], names: ToolNames): ApiTool[] {
  const seen = new Set<string>();
  const out: ApiTool[] = [];
  for (const t of tools) {
    if (t.type !== "function" || !t.function) continue;
    const name = names.api(t.function.name || "");
    if (seen.has(name)) continue;
    seen.add(name);
    const params = t.function.parameters && typeof t.function.parameters === "object" ? t.function.parameters : {};
    const input_schema: Record<string, unknown> = { ...params, type: "object" };
    if (!input_schema.properties) input_schema.properties = {};
    out.push({ name, ...(t.function.description ? { description: t.function.description } : {}), input_schema });
  }
  return out;
}

function convertToolChoice(choice: OpenAIChatRequest["tool_choice"], names: ToolNames): ApiToolChoice | undefined {
  if (choice === undefined || choice === null) return undefined;
  if (typeof choice === "string") {
    if (choice === "none") return { type: "none" };
    if (choice === "required" || choice === "any") return { type: "any" };
    return { type: "auto" };
  }
  const fn = (choice as { function?: { name?: string } }).function;
  if (fn?.name) return { type: "tool", name: names.api(fn.name) };
  return { type: "auto" };
}

// ---------------------------------------------------------------- content

function imageBlock(url: string, notes: string[]): ApiContentBlock | null {
  const data = url.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
  if (data) {
    // The API rejects a media_type that does not match the bytes
    const mediaType = sniffImageType(Buffer.from(data[2].slice(0, 64), "base64"));
    if (!mediaType) {
      notes.push("image skipped (unsupported format)");
      return null;
    }
    return { type: "image", source: { type: "base64", media_type: mediaType, data: data[2] } };
  }
  if (/^https?:\/\//.test(url)) return { type: "image", source: { type: "url", url } };
  notes.push("image skipped (unsupported URL)");
  return null;
}

/** User content: text (non-blank only - the API rejects empty text blocks) and images */
function userBlocks(content: OpenAIChatMessage["content"], notes: string[]): ApiContentBlock[] {
  if (typeof content === "string") return content.trim() ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const out: ApiContentBlock[] = [];
  for (const b of content as OpenAIContentBlock[]) {
    if ((b.type === "text" || b.type === "input_text") && b.text?.trim()) {
      out.push({ type: "text", text: b.text });
    } else if (b.type === "image_url" && b.image_url?.url) {
      const img = imageBlock(b.image_url.url, notes);
      if (img) out.push(img);
    }
  }
  return out;
}

function parseArguments(args: string | undefined): Record<string, unknown> {
  try {
    const v = JSON.parse(args || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

interface ConvertContext {
  names: ToolNames;
  store?: ThinkingStore;
  scope: string;
  notes: string[];
}

/** Assistant turn: verbatim from the store (incl. thinking) or rebuilt from text + tool_calls */
function assistantBlocks(m: OpenAIChatMessage, ctx: ConvertContext): ApiContentBlock[] {
  const text = extractText(m.content);
  const calls = m.tool_calls || [];
  const stored = calls.length
    ? ctx.store?.forToolCalls(calls.map((c) => c.id), ctx.scope)
    : ctx.store?.forText(text, ctx.scope);
  if (stored) return stored;

  const out: ApiContentBlock[] = [];
  if (text.trim()) out.push({ type: "text", text });
  for (const c of calls) {
    out.push({
      type: "tool_use",
      id: c.id,
      name: ctx.names.api(c.function?.name || ""),
      input: parseArguments(c.function?.arguments),
    });
  }
  return out;
}

function toolResultBlock(m: OpenAIChatMessage): ApiToolResultBlock {
  return {
    type: "tool_result",
    tool_use_id: m.tool_call_id || "",
    content: extractText(m.content) || "(empty result)",
  };
}

const MISSING_RESULT = "No result was returned for this tool call.";

/**
 * OpenAI messages -> alternating API messages.
 *   - system messages go to the system prompt (not here)
 *   - role=tool -> tool_result blocks in the next user message
 *   - consecutive turns of the same role are merged
 *   - every tool_use gets its tool_result (missing ones: is_error), results
 *     without a matching tool_use become plain text (history cut by client)
 *   - a trailing assistant turn without tool calls is dropped (prefill is
 *     not supported by the 5.5 models)
 */
export function convertMessages(messages: OpenAIChatMessage[], ctx: ConvertContext): ApiMessage[] {
  const out: ApiMessage[] = [];
  const push = (role: ApiMessage["role"], blocks: ApiContentBlock[]) => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: [...blocks] });
  };

  for (const m of messages) {
    if (m.role === "user") push("user", userBlocks(m.content, ctx.notes));
    else if (m.role === "tool") push("user", [toolResultBlock(m)]);
    else if (m.role === "assistant") push("assistant", assistantBlocks(m, ctx));
  }

  // Drop a trailing assistant turn that would act as prefill
  while (out.length > 0) {
    const last = out[out.length - 1];
    if (last.role !== "assistant" || last.content.some((b) => b.type === "tool_use")) break;
    out.pop();
    ctx.notes.push("trailing assistant turn dropped");
  }

  // Pair tool_use and tool_result
  for (let i = 0; i < out.length; i++) {
    const msg = out[i];
    if (msg.role !== "user") continue;
    const prev = i > 0 ? out[i - 1] : undefined;
    const expected = new Set(
      prev?.role === "assistant"
        ? prev.content.filter((b) => b.type === "tool_use").map((b) => (b as { id: string }).id)
        : []
    );
    const results: ApiContentBlock[] = [];
    const rest: ApiContentBlock[] = [];
    const answered = new Set<string>();
    for (const b of msg.content) {
      if (b.type !== "tool_result") {
        rest.push(b);
      } else if (expected.has(b.tool_use_id) && !answered.has(b.tool_use_id)) {
        answered.add(b.tool_use_id);
        results.push(b);
      } else {
        rest.push({ type: "text", text: `[Tool result ${b.tool_use_id || "(no id)"}]\n${b.content}` });
        ctx.notes.push("orphan tool result kept as text");
      }
    }
    for (const id of expected) {
      if (!answered.has(id)) {
        results.push({ type: "tool_result", tool_use_id: id, content: MISSING_RESULT, is_error: true });
        ctx.notes.push("missing tool result filled");
      }
    }
    msg.content = [...results, ...rest];
  }
  // Tool calls of the last assistant turn without any user message after it
  const last = out[out.length - 1];
  if (last?.role === "assistant") {
    const ids = last.content.filter((b) => b.type === "tool_use").map((b) => (b as { id: string }).id);
    out.push({
      role: "user",
      content: ids.map((id) => ({ type: "tool_result", tool_use_id: id, content: MISSING_RESULT, is_error: true })),
    });
    ctx.notes.push("missing tool result filled");
  }
  return out;
}

/** Budget thinking (Haiku 4.5) needs the thinking block of an open tool loop - without it, go without thinking */
function openLoopLacksThinking(messages: ApiMessage[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user") {
      if (m.content.some((b) => b.type !== "tool_result")) return false;
      continue;
    }
    return !m.content.some((b) => b.type === "thinking" || b.type === "redacted_thinking");
  }
  return false;
}

// ---------------------------------------------------------------- request

export function buildMessagesRequest(req: OpenAIChatRequest, opts: BuildOptions = {}): BuiltRequest {
  const model = resolveApiModel(req.model);
  const cacheTtl = getCacheTtl();
  const cache: CacheControl = { type: "ephemeral", ttl: cacheTtl };
  const notes: string[] = [];
  const names = new ToolNames(req.tools ?? []);
  const betas: string[] = [];
  if (cacheTtl === "1h") betas.push(CACHE_TTL_BETA);

  const messages = convertMessages(req.messages || [], { names, store: opts.store, scope: opts.scope ?? "", notes });
  if (messages.length === 0) {
    throw new RequestConversionError("The request contains no user content.");
  }

  const body: MessagesRequestBody = {
    model: model.id,
    max_tokens: 0,
    messages,
    cache_control: cache,
    stream: true,
  };

  const system = extractSystemPrompt(req.messages || []);
  if (system) body.system = [{ type: "text", text: system, cache_control: cache }];

  // Thinking and effort - exactly what the client asked for
  const effort = extractEffort(req);
  let thinking: ApiThinking | undefined;
  let minTokens = 1;
  if (model.thinking === "adaptive") {
    const display = getThinkingDisplay();
    thinking = {
      type: "adaptive",
      ...(display ? { display } : {}),
      block_binding: { prefix_mismatch_behavior: "drop_block" },
    };
    betas.push(THINKING_BINDING_BETA);
    if (effort) body.output_config = { effort };
  } else if (effort) {
    if (openLoopLacksThinking(messages)) {
      notes.push("thinking off for this turn (tool loop without stored thinking)");
    } else {
      thinking = { type: "enabled", budget_tokens: BUDGETS[effort] };
      minTokens = BUDGETS[effort] + 4096;
    }
  }
  if (thinking) body.thinking = thinking;

  const requested = typeof req.max_tokens === "number" && req.max_tokens > 0 ? Math.floor(req.max_tokens) : defaultMaxTokens();
  body.max_tokens = Math.min(model.maxOutput, Math.max(requested, minTokens));

  // Sampling: not combinable with thinking
  if (!thinking && typeof req.temperature === "number" && Number.isFinite(req.temperature)) {
    body.temperature = Math.min(1, Math.max(0, req.temperature));
  }

  const tools = convertTools(req.tools ?? [], names);
  if (tools.length > 0) {
    body.tools = tools;
    let choice = convertToolChoice(req.tool_choice, names);
    if (choice && (choice.type === "any" || choice.type === "tool") && (thinking || !model.forcedToolsAllowed)) {
      choice = { type: "auto" };
      notes.push("forced tool choice relaxed to auto");
    }
    if (choice) body.tool_choice = choice;
  }

  return { body, betas, model, toolNames: names.renamed(), cacheTtl, notes };
}
