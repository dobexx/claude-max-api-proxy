/**
 * Stream translation and the API client against a simulated Messages API
 * (local HTTP server with SSE) - no real API calls, no keys.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import type { AddressInfo } from "net";
import { parseSse, runMessages, ANTHROPIC_VERSION } from "./client.js";
import { ApiError, apiErrorInfo } from "./errors.js";
import { CompletionBuilder, MessagesStreamTranslator, SseChunkWriter, type StreamEvent } from "./stream.js";
import { buildMessagesRequest } from "./request.js";
import { ThinkingStore } from "./thinking-store.js";
import { callCost } from "./pricing.js";

const sse = (events: Array<Record<string, unknown>>) =>
  events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

/** Thinking + text + tool call, as the API streams it */
const TOOL_STREAM = [
  { type: "message_start", message: { model: "claude-opus-5-5", usage: { input_tokens: 12, cache_read_input_tokens: 3000, cache_creation_input_tokens: 500, cache_creation: { ephemeral_1h_input_tokens: 500 }, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Wetter " } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "abfragen." } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SIG" } },
  { type: "content_block_stop", index: 0 },
  { type: "ping" },
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Moment." } },
  { type: "content_block_stop", index: 1 },
  { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_A", name: "web_search", input: {} } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"q": "Wet' } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: 'ter Paris"}' } },
  { type: "content_block_stop", index: 2 },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 42 } },
  { type: "message_stop" },
];

interface Recorded {
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

let server: http.Server;
let base: string;
const seen: Recorded[] = [];
/** What the fake API answers next */
let next: (res: http.ServerResponse) => void = () => {};

before(async () => {
  server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      seen.push({ headers: req.headers, body: JSON.parse(data) });
      next(res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

/** SSE answer, written in awkward pieces (split inside lines, CRLF) */
function answerStream(events: Array<Record<string, unknown>>) {
  next = (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const text = sse(events).replace(/\n/g, "\r\n");
    let i = 0;
    const step = () => {
      if (i >= text.length) return res.end();
      res.write(text.slice(i, i + 37));
      i += 37;
      setImmediate(step);
    };
    step();
  };
}

function answerError(status: number, body: unknown, headers: Record<string, string> = {}) {
  next = (res) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
}

const chunksOf = (out: string) =>
  out
    .split("\n\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6)) as { choices: Array<{ delta: Record<string, unknown>; finish_reason: string | null }>; usage?: Record<string, number> });

describe("parseSse", () => {
  it("events, multi-line data, comments, CRLF, chunk borders", async () => {
    async function* src() {
      yield ": keep-alive\r\nevent: a\r\ndata: 1\r\ndata: 2\r\n\r\nda";
      yield new TextEncoder().encode("ta: ä\n\ndata: last");
    }
    const got = [];
    for await (const m of parseSse(src())) got.push(m);
    assert.deepEqual(got, [
      { event: "a", data: "1\n2" },
      { event: "message", data: "ä" },
      { event: "message", data: "last" },
    ]);
  });
});

describe("stream translation", () => {
  it("OpenAI chunks like the CLI path: role, reasoning, content, tool_calls, finish + usage, [DONE]", () => {
    let out = "";
    const t = new MessagesStreamTranslator(new SseChunkWriter((s) => (out += s), "r1", "claude-opus-5-5"), new Map([["web_search", "web.search"]]));
    for (const e of TOOL_STREAM) t.handle({ data: e });
    t.end();
    const chunks = chunksOf(out);
    assert.equal(chunks[0].choices[0].delta.role, "assistant");
    assert.equal(chunks.map((c) => c.choices[0].delta.reasoning ?? "").join(""), "Wetter abfragen.");
    assert.equal(chunks.map((c) => c.choices[0].delta.content ?? "").join(""), "Moment.");
    const tc = chunks.flatMap((c) => (c.choices[0].delta.tool_calls as Array<Record<string, any>>) ?? []);
    assert.deepEqual(tc[0], { index: 0, id: "toolu_A", type: "function", function: { name: "web.search", arguments: "" } });
    assert.equal(tc.slice(1).map((x) => x.function.arguments).join(""), '{"q": "Wetter Paris"}');
    const last = chunks[chunks.length - 1];
    assert.equal(last.choices[0].finish_reason, "tool_calls");
    assert.deepEqual(last.usage, { prompt_tokens: 3512, completion_tokens: 42, total_tokens: 3554, cache_read_input_tokens: 3000, cache_creation_input_tokens: 500 });
    assert.ok(out.endsWith("data: [DONE]\n\n"));
    assert.deepEqual(t.content(), [
      { type: "thinking", thinking: "Wetter abfragen.", signature: "SIG" },
      { type: "text", text: "Moment." },
      { type: "tool_use", id: "toolu_A", name: "web_search", input: { q: "Wetter Paris" } },
    ]);
  });

  it("non-streaming answer, text blocks joined, max_tokens -> length", () => {
    const b = new CompletionBuilder("r2", "claude-haiku-5-5");
    const t = new MessagesStreamTranslator(b);
    const evs: StreamEvent[] = [
      { data: { type: "message_start", message: { usage: { input_tokens: 5 } } } },
      { data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "Teil 1" } } },
      { data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } },
      { data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Teil 2" } } },
      { data: { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 9 } } },
      { data: { type: "message_stop" } },
    ];
    for (const e of evs) t.handle(e);
    const r = b.response();
    assert.equal(r.choices[0].message.content, "Teil 1\n\nTeil 2");
    assert.equal(r.choices[0].finish_reason, "length");
    assert.deepEqual(r.usage, { prompt_tokens: 5, completion_tokens: 9, total_tokens: 14 });
  });

  it("error event mid-stream -> ApiError (overloaded); cut-off stream -> ApiError", () => {
    const t = new MessagesStreamTranslator(new CompletionBuilder("r", "m"));
    t.handle({ data: TOOL_STREAM[0] });
    assert.throws(
      () => t.handle({ data: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } } }),
      (e: unknown) => e instanceof ApiError && e.info.kind === "overloaded" && e.info.status === 503
    );
    assert.throws(() => t.end(), (e: unknown) => e instanceof ApiError && e.info.status === 502);
  });
});

describe("error mapping", () => {
  it("credit exhausted: 402, 429 spend cap, 400 own spend limit", () => {
    assert.equal(apiErrorInfo(402, { error: { type: "billing_error", message: "x" } }).kind, "credit");
    const cap = apiErrorInfo(429, { error: { type: "rate_limit_error", message: "cap", details: { error_code: "enforced_spend_limit_reached" } } });
    assert.equal(cap.kind, "credit");
    assert.equal(cap.body.error.code, "insufficient_quota");
    assert.equal(apiErrorInfo(400, { error: { type: "invalid_request_error", message: "You have reached your specified API usage spend limit." } }).kind, "credit");
    assert.equal(apiErrorInfo(400, { error: { type: "invalid_request_error", message: "Your credit balance is too low" } }).kind, "credit");
  });

  it("rate limit with retry-after, overloaded, auth, too long, server", () => {
    const rl = apiErrorInfo(429, { error: { type: "rate_limit_error", message: "slow down" } }, "12");
    assert.equal(rl.kind, "rate_limit");
    assert.equal(rl.retryAfterSec, 12);
    assert.equal(apiErrorInfo(529, {}).status, 503);
    assert.equal(apiErrorInfo(401, { error: { type: "authentication_error", message: "invalid x-api-key" } }).kind, "auth");
    const long = apiErrorInfo(400, { error: { type: "invalid_request_error", message: "prompt is too long: 1200000 tokens" } });
    assert.equal(long.body.error.code, "context_length_exceeded");
    assert.equal(apiErrorInfo(500, null).kind, "server");
  });

  it("workspace problems of a key scoped to the organization: auth (account setting, not the request)", () => {
    const missing =
      "This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header with the ID of the workspace to use. Add the header, or use an API key that is scoped to a workspace.";
    assert.equal(apiErrorInfo(400, { error: { type: "invalid_request_error", message: missing } }).kind, "auth");
    assert.equal(apiErrorInfo(400, { error: { type: "invalid_request_error", message: "anthropic-workspace-id header must be a valid workspace ID." } }).kind, "auth");
    assert.equal(apiErrorInfo(404, { error: { type: "not_found_error", message: "Workspace `5f0c2a9e-1111-2222-3333-444455556666` not found." } }).kind, "auth");
    assert.equal(apiErrorInfo(404, { error: { type: "not_found_error", message: "model: claude-unknown" } }).kind, "not_found");
    assert.equal(apiErrorInfo(400, { error: { type: "invalid_request_error", message: "messages.0.content: empty" } }).kind, "invalid_request");
  });
});

describe("client against the simulated API", { timeout: 20_000 }, () => {
  it("headers, body with cache marks, streamed answer, thinking restored on the next turn, cost", async () => {
    const store = new ThinkingStore();
    const req = {
      model: "claude-opus-5-5",
      stream: true,
      tools: [{ type: "function" as const, function: { name: "web.search", parameters: { type: "object" } } }],
      messages: [
        { role: "system" as const, content: "Sei knapp." },
        { role: "user" as const, content: "Wetter Paris?" },
      ],
    };
    const built = buildMessagesRequest(req, { store, scope: "loupz" });
    answerStream(TOOL_STREAM);
    let out = "";
    const writer = new SseChunkWriter((s) => (out += s), "r3", built.model.id);
    const t = await runMessages(
      { apiKey: "sk-test-key", workspaceId: "wrkspc_TEST", body: built.body, betas: built.betas, baseUrl: base },
      writer,
      built.toolNames
    );

    const call = seen[seen.length - 1];
    assert.equal(call.headers["x-api-key"], "sk-test-key");
    assert.equal(call.headers["anthropic-workspace-id"], "wrkspc_TEST");
    assert.equal(call.headers["anthropic-version"], ANTHROPIC_VERSION);
    assert.equal(call.headers["anthropic-beta"], built.betas.join(","));
    assert.equal(call.headers.authorization, undefined);
    assert.equal(call.body.stream, true);
    assert.deepEqual(call.body.cache_control, { type: "ephemeral", ttl: "1h" });
    assert.ok(out.includes('"finish_reason":"tool_calls"'));
    assert.ok(out.includes('"name":"web.search"'));

    // cost of the call: 12 input, 3000 read, 500 written (1h), 42 output
    const cost = callCost(built.model.id, t.usage, built.cacheTtl)!;
    assert.ok(Math.abs(cost.usd - (12 * 4 + 3000 * 0.2 + 500 * 8 + 42 * 20) / 1e6) < 1e-12);

    // next turn: the client sends text + tool_calls + result, the proxy restores the thinking block
    store.remember(t.content(), "loupz");
    const next2 = buildMessagesRequest(
      {
        ...req,
        messages: [
          ...req.messages,
          { role: "assistant", content: "Moment.", tool_calls: [{ id: "toolu_A", type: "function", function: { name: "web.search", arguments: '{"q": "Wetter Paris"}' } }] },
          { role: "tool", tool_call_id: "toolu_A", content: "17 Grad" },
        ],
      },
      { store, scope: "loupz" }
    );
    assert.deepEqual(next2.body.messages[1].content[0], { type: "thinking", thinking: "Wetter abfragen.", signature: "SIG" });
    assert.equal(next2.body.messages[2].content[0].type, "tool_result");
  });

  it("HTTP errors become ApiError before anything was emitted (fallback possible)", async () => {
    answerError(429, { type: "error", error: { type: "rate_limit_error", message: "Spend cap", details: { error_code: "enforced_spend_limit_reached" } } });
    let emitted = "";
    const built = buildMessagesRequest({ model: "haiku", messages: [{ role: "user", content: "x" }] });
    await assert.rejects(
      runMessages({ apiKey: "sk-test-key", body: built.body, baseUrl: base }, new SseChunkWriter((s) => (emitted += s), "r4", "m")),
      (e: unknown) => e instanceof ApiError && e.info.kind === "credit" && !e.message.includes("sk-test-key")
    );
    assert.equal(emitted, "");

    answerError(529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } });
    await assert.rejects(
      runMessages({ apiKey: "k", body: built.body, baseUrl: base }, new CompletionBuilder("r5", "m")),
      (e: unknown) => e instanceof ApiError && e.info.kind === "overloaded"
    );
  });

  it("stream cut off without message_stop -> ApiError", async () => {
    answerStream(TOOL_STREAM.slice(0, 5));
    const built = buildMessagesRequest({ model: "opus", messages: [{ role: "user", content: "x" }] });
    await assert.rejects(
      runMessages({ apiKey: "k", body: built.body, baseUrl: base }, new CompletionBuilder("r6", "m")),
      (e: unknown) => e instanceof ApiError && e.info.status === 502
    );
  });

  it("connection refused -> ApiError 502", async () => {
    const built = buildMessagesRequest({ model: "opus", messages: [{ role: "user", content: "x" }] });
    await assert.rejects(
      runMessages({ apiKey: "k", body: built.body, baseUrl: "http://127.0.0.1:1" }, new CompletionBuilder("r7", "m")),
      (e: unknown) => e instanceof ApiError && e.info.status === 502 && e.info.kind === "server"
    );
  });
});
