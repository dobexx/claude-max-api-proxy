/**
 * Minimal Messages API client: one streaming POST /v1/messages, SSE parser,
 * errors as ApiError. Always streams - non-streaming clients get the stream
 * assembled (CompletionBuilder), so long answers never hit the API's limit
 * for non-streaming requests.
 *
 * The API key goes into the x-api-key header only - never into logs or errors.
 */

import { ApiError, apiErrorInfo } from "./errors.js";
import { MessagesStreamTranslator, type OpenAIEmitter, type StreamEvent } from "./stream.js";
import type { MessagesRequestBody } from "./types.js";

export const ANTHROPIC_VERSION = "2023-06-01";

export function apiBaseUrl(): string {
  return (process.env.ANTHROPIC_API_BASE || "https://api.anthropic.com").replace(/\/+$/, "");
}

export interface SseMessage {
  event: string;
  data: string;
}

/** Server-sent events from a byte stream (\n or \r\n, multi-line data, comments) */
export async function* parseSse(source: AsyncIterable<Uint8Array | string>): AsyncGenerator<SseMessage> {
  const decoder = new TextDecoder();
  let buf = "";
  let event = "";
  let data: string[] = [];
  const flush = (): SseMessage | null => {
    const msg = data.length > 0 ? { event: event || "message", data: data.join("\n") } : null;
    event = "";
    data = [];
    return msg;
  };
  const lines = function* (final: boolean): Generator<string> {
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      yield line;
    }
    if (final && buf) {
      const line = buf.replace(/\r$/, "");
      buf = "";
      yield line;
    }
  };
  const take = function* (final: boolean): Generator<SseMessage> {
    for (const line of lines(final)) {
      if (line === "") {
        const m = flush();
        if (m) yield m;
      } else if (line.startsWith(":")) {
        continue;
      } else {
        const c = line.indexOf(":");
        const field = c >= 0 ? line.slice(0, c) : line;
        const value = c >= 0 ? line.slice(c + 1).replace(/^ /, "") : "";
        if (field === "event") event = value;
        else if (field === "data") data.push(value);
      }
    }
  };
  for await (const chunk of source) {
    buf += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    yield* take(false);
  }
  buf += decoder.decode();
  yield* take(true);
  const m = flush();
  if (m) yield m;
}

export interface MessagesCall {
  apiKey: string;
  /** anthropic-workspace-id - required for keys scoped to the organization */
  workspaceId?: string;
  body: MessagesRequestBody;
  betas?: string[];
  baseUrl?: string;
  signal?: AbortSignal;
}

/** POST /v1/messages (stream) - yields parsed events, throws ApiError on HTTP errors */
export async function* streamMessages(call: MessagesCall): AsyncGenerator<StreamEvent> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "text/event-stream",
    "x-api-key": call.apiKey,
    "anthropic-version": ANTHROPIC_VERSION,
  };
  if (call.workspaceId) headers["anthropic-workspace-id"] = call.workspaceId;
  if (call.betas && call.betas.length > 0) headers["anthropic-beta"] = [...new Set(call.betas)].join(",");

  let res: Response;
  try {
    res = await fetch(`${call.baseUrl ?? apiBaseUrl()}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...call.body, stream: true }),
      signal: call.signal,
    });
  } catch (err) {
    if ((err as Error)?.name === "AbortError") throw err;
    throw new ApiError(
      apiErrorInfo(502, { error: { type: "api_error", message: `connection failed (${(err as Error)?.message || err})` } })
    );
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: { message: text.slice(0, 200) } };
    }
    throw new ApiError(apiErrorInfo(res.status, parsed, res.headers.get("retry-after")));
  }
  if (!res.body) {
    throw new ApiError(apiErrorInfo(502, { error: { type: "api_error", message: "empty response body" } }));
  }

  for await (const msg of parseSse(res.body as unknown as AsyncIterable<Uint8Array>)) {
    if (!msg.data || msg.data === "[DONE]") continue;
    let data: unknown;
    try {
      data = JSON.parse(msg.data);
    } catch {
      continue; // not JSON - ignore rather than fail the whole answer
    }
    yield { event: msg.event, data };
  }
}

/**
 * One complete call: stream events into the emitter, return the translator
 * (content for the ThinkingStore, usage for pricing). Errors before or during
 * the stream are thrown as ApiError - the caller decides between an error
 * answer and a fallback (nothing has been emitted yet when an HTTP error
 * comes back).
 */
export async function runMessages(
  call: MessagesCall,
  emitter: OpenAIEmitter,
  toolNames?: Map<string, string>
): Promise<MessagesStreamTranslator> {
  const t = new MessagesStreamTranslator(emitter, toolNames);
  for await (const ev of streamMessages(call)) {
    t.handle(ev);
    if (t.finished) break;
  }
  t.end();
  return t;
}
