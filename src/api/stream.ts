/**
 * Messages API stream events -> OpenAI chat chunks, in the same shape as the
 * CLI path (tool-runs.ts StreamingSink): role on the first chunk, content,
 * reasoning (OpenWebUI's collapsible thinking), tool_calls (index/id/name
 * first, then argument pieces), a final chunk with finish_reason + usage
 * (prompt incl. cache), then [DONE].
 *
 * The translator also rebuilds the complete assistant content (thinking with
 * signature, text, tool_use) for the ThinkingStore, and keeps the raw usage
 * for pricing.
 */

import { toOpenAIUsage, type OpenAIUsage } from "../adapter/cli-to-openai.js";
import type { OpenAIChatResponse, OpenAIToolCall } from "../types/openai.js";
import { ApiError, apiErrorInfo, statusForErrorType } from "./errors.js";
import type { ApiContentBlock, ApiUsage } from "./types.js";

export type FinishReason = "stop" | "length" | "tool_calls" | "content_filter";

/** Receiver of the translated stream (streaming writer or non-stream builder) */
export interface OpenAIEmitter {
  text(t: string): void;
  reasoning(t: string): void;
  toolCallStart(index: number, id: string, name: string): void;
  toolCallArgs(index: number, partial: string): void;
  finish(reason: FinishReason, usage?: OpenAIUsage): void;
}

export interface StreamEvent {
  event?: string;
  data: unknown;
}

export function finishReason(stop: string | null | undefined): FinishReason {
  switch (stop) {
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "length";
    case "refusal":
      return "content_filter";
    default:
      return "stop"; // end_turn, stop_sequence, pause_turn
  }
}

interface BlockState {
  type: string;
  text: string;
  signature: string;
  data: string;
  id: string;
  name: string;
  json: string;
  toolIndex: number;
}

type AnyEvent = {
  type?: string;
  index?: number;
  message?: { model?: string; usage?: ApiUsage };
  content_block?: { type?: string; id?: string; name?: string; text?: string; thinking?: string; signature?: string; data?: string };
  delta?: { type?: string; text?: string; thinking?: string; signature?: string; partial_json?: string; stop_reason?: string | null };
  usage?: ApiUsage;
  error?: { type?: string; message?: string };
};

export class MessagesStreamTranslator {
  private blocks = new Map<number, BlockState>();
  private order: number[] = [];
  private toolCount = 0;
  private textSeen = false;
  private reasoningSeen = false;
  private apiUsage: ApiUsage = {};
  private stop: string | null = null;
  private done = false;
  model = "";

  constructor(
    private out: OpenAIEmitter,
    /** API tool name -> client tool name (renamed tools only) */
    private toolNames: Map<string, string> = new Map()
  ) {}

  get finished(): boolean {
    return this.done;
  }

  get stopReason(): string | null {
    return this.stop;
  }

  /** Raw usage of this call (for pricing) */
  get usage(): ApiUsage {
    return this.apiUsage;
  }

  /** OpenAI usage: prompt incl. cache read/creation */
  get openaiUsage(): OpenAIUsage | undefined {
    return toOpenAIUsage(this.apiUsage);
  }

  /** Complete assistant content as the API produced it (for the ThinkingStore) */
  content(): ApiContentBlock[] {
    const out: ApiContentBlock[] = [];
    for (const i of this.order) {
      const b = this.blocks.get(i)!;
      if (b.type === "thinking") out.push({ type: "thinking", thinking: b.text, signature: b.signature });
      else if (b.type === "redacted_thinking") out.push({ type: "redacted_thinking", data: b.data });
      else if (b.type === "text" && b.text) out.push({ type: "text", text: b.text });
      else if (b.type === "tool_use") out.push({ type: "tool_use", id: b.id, name: b.name, input: parseInput(b.json) });
    }
    return out;
  }

  /** Feed one stream event. Throws ApiError on an error event. */
  handle(ev: StreamEvent): void {
    const e = (ev.data ?? {}) as AnyEvent;
    const type = e.type || ev.event;
    switch (type) {
      case "message_start":
        this.model = e.message?.model || this.model;
        this.mergeUsage(e.message?.usage);
        break;
      case "content_block_start":
        this.blockStart(e.index ?? this.order.length, e.content_block ?? {});
        break;
      case "content_block_delta":
        this.blockDelta(e.index ?? -1, e.delta ?? {});
        break;
      case "message_delta":
        if (e.delta?.stop_reason !== undefined) this.stop = e.delta.stop_reason;
        this.mergeUsage(e.usage);
        break;
      case "message_stop":
        this.finish();
        break;
      case "error": {
        const errType = e.error?.type || "api_error";
        throw new ApiError(apiErrorInfo(statusForErrorType(errType), { error: e.error }));
      }
      default:
        break; // ping, content_block_stop, unknown future events
    }
  }

  /** Stream ended - without message_stop it was cut off */
  end(): void {
    if (this.done) return;
    throw new ApiError(
      apiErrorInfo(502, { error: { type: "api_error", message: "The API stream ended before the response was complete." } })
    );
  }

  private finish(): void {
    if (this.done) return;
    this.done = true;
    this.out.finish(finishReason(this.stop), this.openaiUsage);
  }

  private mergeUsage(u: ApiUsage | undefined): void {
    if (!u) return;
    for (const [k, v] of Object.entries(u)) {
      if (v !== null && v !== undefined) (this.apiUsage as Record<string, unknown>)[k] = v;
    }
  }

  private blockStart(index: number, cb: NonNullable<AnyEvent["content_block"]>): void {
    const b: BlockState = {
      type: cb.type || "unknown",
      text: "",
      signature: cb.signature || "",
      data: cb.data || "",
      id: cb.id || "",
      name: cb.name || "",
      json: "",
      toolIndex: -1,
    };
    this.blocks.set(index, b);
    this.order.push(index);
    if (b.type === "tool_use") {
      b.toolIndex = this.toolCount++;
      this.out.toolCallStart(b.toolIndex, b.id, this.toolNames.get(b.name) ?? b.name);
    } else if (b.type === "text" && cb.text) {
      this.emitText(b, cb.text);
    } else if (b.type === "thinking" && cb.thinking) {
      this.emitReasoning(b, cb.thinking);
    }
  }

  private blockDelta(index: number, d: NonNullable<AnyEvent["delta"]>): void {
    const b = this.blocks.get(index);
    if (!b) return;
    switch (d.type) {
      case "text_delta":
        if (d.text) this.emitText(b, d.text);
        break;
      case "thinking_delta":
        if (d.thinking) this.emitReasoning(b, d.thinking);
        break;
      case "signature_delta":
        b.signature += d.signature || "";
        break;
      case "input_json_delta":
        if (d.partial_json) {
          b.json += d.partial_json;
          this.out.toolCallArgs(b.toolIndex, d.partial_json);
        }
        break;
      default:
        break;
    }
  }

  /** Text blocks reach the client as one text, separated by a blank line */
  private emitText(b: BlockState, t: string): void {
    if (!b.text && this.textSeen) this.out.text("\n\n");
    b.text += t;
    this.textSeen = true;
    this.out.text(t);
  }

  private emitReasoning(b: BlockState, t: string): void {
    if (!b.text && this.reasoningSeen) this.out.reasoning("\n\n");
    b.text += t;
    this.reasoningSeen = true;
    this.out.reasoning(t);
  }
}

function parseInput(json: string): Record<string, unknown> {
  if (!json.trim()) return {};
  try {
    const v = JSON.parse(json);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------- emitters

/** Streaming: OpenAI SSE chunks, same format as the CLI path */
export class SseChunkWriter implements OpenAIEmitter {
  private roleSent = false;
  ended = false;

  constructor(
    private write: (s: string) => void,
    private requestId: string,
    private model: string
  ) {}

  private chunk(delta: Record<string, unknown>, finish: FinishReason | null = null, usage?: OpenAIUsage): void {
    if (this.ended) return;
    if (!this.roleSent) {
      delta = { role: "assistant", ...delta };
      this.roleSent = true;
    }
    const c: Record<string, unknown> = {
      id: `chatcmpl-${this.requestId}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: this.model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    };
    if (usage) c.usage = usage;
    this.write(`data: ${JSON.stringify(c)}\n\n`);
  }

  text(t: string): void {
    if (t) this.chunk({ content: t });
  }

  reasoning(t: string): void {
    if (t) this.chunk({ reasoning: t });
  }

  toolCallStart(index: number, id: string, name: string): void {
    this.chunk({ tool_calls: [{ index, id, type: "function", function: { name, arguments: "" } }] });
  }

  toolCallArgs(index: number, partial: string): void {
    if (partial) this.chunk({ tool_calls: [{ index, function: { arguments: partial } }] });
  }

  finish(reason: FinishReason, usage?: OpenAIUsage): void {
    this.chunk({}, reason, usage);
    this.ended = true;
    this.write("data: [DONE]\n\n");
  }
}

/** Non-streaming: collects the stream into one chat.completion */
export class CompletionBuilder implements OpenAIEmitter {
  private content = "";
  private calls: OpenAIToolCall[] = [];
  private reason: FinishReason | null = null;
  private usage: OpenAIUsage | undefined;

  constructor(
    private requestId: string,
    private model: string
  ) {}

  text(t: string): void {
    this.content += t;
  }

  reasoning(): void {
    // Non-streaming responses carry no reasoning field (as in the CLI path)
  }

  toolCallStart(index: number, id: string, name: string): void {
    this.calls[index] = { id, type: "function", function: { name, arguments: "" } };
  }

  toolCallArgs(index: number, partial: string): void {
    const c = this.calls[index];
    if (c) c.function.arguments += partial;
  }

  finish(reason: FinishReason, usage?: OpenAIUsage): void {
    this.reason = reason;
    this.usage = usage;
  }

  response(): OpenAIChatResponse {
    const calls = this.calls.filter(Boolean);
    return {
      id: `chatcmpl-${this.requestId}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: this.model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: this.content || (calls.length > 0 ? null : ""),
            ...(calls.length > 0 ? { tool_calls: calls } : {}),
          },
          finish_reason: this.reason ?? "stop",
        },
      ],
      usage: this.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
  }
}
