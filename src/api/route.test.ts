/**
 * API path end to end: real proxy server, simulated Messages API
 * (ANTHROPIC_API_BASE), fake CLI for the subscription fallback.
 * No real API calls, no real keys.
 */

import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { startServer, stopServer } from "../server/index.js";
import { initApiKey } from "../server/auth.js";
import { _resetAccountsForTests } from "../accounts/pool.js";
import { _resetApiAccountsForTests, apiStatus } from "./accounts.js";

const FAKE_CLI = String.raw`#!/usr/bin/env node
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const ev = (event) => out({ type: "stream_event", event, session_id: "s", uuid: "u" });
if (process.argv.includes("/usage")) { process.stdout.write("Current week (all models): 10% used\n"); process.exit(0); }
let p = "";
process.stdin.on("data", (c) => (p += c));
process.stdin.on("end", () => {
  out({ type: "system", subtype: "init", model: "claude-haiku-4-5-20251001" });
  ev({ type: "message_start", message: { model: "claude-haiku-4-5", usage: { input_tokens: 3, output_tokens: 0 } } });
  ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "SUBSCRIPTION" } });
  ev({ type: "content_block_stop", index: 0 });
  ev({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } });
  out({ type: "result", subtype: "success", is_error: false, result: "SUBSCRIPTION", num_turns: 1,
        usage: { input_tokens: 3, output_tokens: 1 }, session_id: "s" });
});
`;

const DAY = 24 * 60 * 60 * 1000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

type Mode = "ok" | "tool" | "credit" | "rate" | "bad" | "ws";
const modes: Record<string, Mode> = {};
const seen: Array<{ key: string; body: any; beta: string; ws: string }> = [];

const sse = (events: Array<Record<string, unknown>>) =>
  events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

function answer(key: string): Array<Record<string, unknown>> {
  const who = key.replace("sk-test-", "");
  const start = { type: "message_start", message: { model: "claude-opus-5-5", usage: { input_tokens: 20, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 1 } } };
  const think = [
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "ueberlegt" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: `SIG-${who}` } },
    { type: "content_block_stop", index: 0 },
  ];
  if (modes[who] === "tool") {
    return [start, ...think,
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: `toolu_${who}`, name: "get_weather", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"city":"Paris"}' } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 30 } },
      { type: "message_stop" }];
  }
  return [start, ...think,
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: `API=${who}` } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } },
    { type: "message_stop" }];
}

let tmp = "";
let api: http.Server;
let server: Server;
let baseUrl = "";
const savedEnv = { ...process.env };

before(async () => {
  api = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const key = String(req.headers["x-api-key"] || "");
      seen.push({
        key,
        body: JSON.parse(data),
        beta: String(req.headers["anthropic-beta"] || ""),
        ws: String(req.headers["anthropic-workspace-id"] || ""),
      });
      const mode = modes[key.replace("sk-test-", "")] ?? "ok";
      if (mode === "credit") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } }));
        return;
      }
      if (mode === "ws") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header with the ID of the workspace to use. Add the header, or use an API key that is scoped to a workspace." } }));
        return;
      }
      if (mode === "bad") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "tools.0.custom.input_schema: JSON schema is invalid" } }));
        return;
      }
      if (mode === "rate") {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "30" });
        res.end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Too many requests" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sse(answer(key)));
    });
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", () => r()));

  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cmap-api-route-"));
  const bin = path.join(tmp, "claude");
  fs.writeFileSync(bin, FAKE_CLI, { mode: 0o755 });
  fs.mkdirSync(path.join(tmp, "sub"));
  fs.writeFileSync(path.join(tmp, "sub", ".credentials.json"), "{}");
  const now = Date.now();
  Object.assign(process.env, {
    CLAUDE_BIN: bin,
    ACCOUNTS_DIR: tmp,
    ACCOUNTS: "sub",
    PROXY_API_KEY: "off",
    TOOL_MODE: "mcp",
    THINKING_DISPLAY: "off",
    ANTHROPIC_API_BASE: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
    API_ACCOUNTS: "loupz,jungherz",
    ANTHROPIC_KEY_LOUPZ: "sk-test-loupz",
    ANTHROPIC_KEY_JUNGHERZ: "sk-test-jungherz",
    API_WORKSPACE_JUNGHERZ: "wrkspc_TestJungherz",
    // loupz expires first -> preferred while below pace
    API_PERIOD_LOUPZ: `${day(now - 20 * DAY)}..${day(now + 10 * DAY)}`,
    API_PERIOD_JUNGHERZ: `${day(now - 5 * DAY)}..${day(now + 25 * DAY)}`,
  });
  initApiKey();
  server = await startServer({ port: 0 });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await stopServer();
  await new Promise<void>((r) => api.close(() => r()));
  _resetApiAccountsForTests();
  _resetAccountsForTests();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.env = savedEnv;
});

beforeEach(() => {
  for (const k of Object.keys(modes)) delete modes[k];
  seen.length = 0;
  delete process.env.API_ROUTING;
  fs.rmSync(path.join(tmp, "api-ledger.json"), { force: true });
  _resetAccountsForTests();
  _resetApiAccountsForTests();
});

async function chat(body: Record<string, unknown>): Promise<{ status: number; text: string; json?: any; chunks: any[] }> {
  const r = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "claude-opus-5-5", ...body }),
  });
  const text = await r.text();
  if (!body.stream) return { status: r.status, text, json: JSON.parse(text), chunks: [] };
  const chunks = text.split("\n\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));
  return { status: r.status, text, chunks };
}

const content = (r: { json?: any; chunks: any[] }) =>
  r.json ? r.json.choices[0].message.content : r.chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("");

const TOOLS = [{ type: "function", function: { name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } } } } }];

describe("API accounts in the proxy", { timeout: 30_000 }, () => {
  it("non-streaming: answered by the account whose credit expires first, cost booked", async () => {
    const r = await chat({ messages: [{ role: "user", content: "Hallo 1" }] });
    assert.equal(r.status, 200);
    assert.equal(content(r), "API=loupz");
    assert.equal(r.json.model, "claude-opus-5-5");
    assert.equal(r.json.usage.prompt_tokens, 1020);
    assert.equal(seen[0].key, "sk-test-loupz");
    assert.deepEqual(seen[0].body.cache_control, { type: "ephemeral", ttl: "1h" });
    const s = apiStatus() as { accounts: Array<Record<string, any>> };
    assert.equal(s.accounts.find((a) => a.name === "loupz")!.calls, 1);
  });

  it("streaming tool loop: tool_calls to the client, thinking restored, chat stays on its account", async () => {
    modes.loupz = "tool";
    const first = [{ role: "user", content: "Wetter Paris? (tool loop)" }];
    const r1 = await chat({ stream: true, tools: TOOLS, messages: first });
    const calls = r1.chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? []);
    assert.equal(calls[0].function.name, "get_weather");
    assert.equal(calls[0].id, "toolu_loupz");
    assert.equal(r1.chunks[r1.chunks.length - 1].choices[0].finish_reason, "tool_calls");
    assert.ok(r1.text.trim().endsWith("data: [DONE]"));

    modes.loupz = "ok";
    const r2 = await chat({
      stream: true,
      tools: TOOLS,
      messages: [
        ...first,
        { role: "assistant", content: null, tool_calls: [{ id: "toolu_loupz", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }] },
        { role: "tool", tool_call_id: "toolu_loupz", content: "17 Grad" },
      ],
    });
    assert.equal(content(r2), "API=loupz");
    const sent = seen[1].body.messages;
    assert.deepEqual(sent[1].content[0], { type: "thinking", thinking: "ueberlegt", signature: "SIG-loupz" });
    assert.equal(sent[2].content[0].type, "tool_result");
    assert.ok(seen[1].beta.includes("thinking-binding-controls"));
  });

  it("credit gone on loupz: next account, loupz blocked for the period", async () => {
    modes.loupz = "credit";
    const r = await chat({ stream: true, messages: [{ role: "user", content: "Hallo 3" }] });
    assert.equal(content(r), "API=jungherz");
    assert.deepEqual(seen.map((s) => s.key), ["sk-test-loupz", "sk-test-jungherz"]);
    const s = apiStatus() as { accounts: Array<Record<string, any>> };
    assert.equal(s.accounts.find((a) => a.name === "loupz")!.status, "blocked");
  });

  it("every API account fails before output: the subscription answers", async () => {
    modes.loupz = "rate";
    modes.jungherz = "credit";
    const r = await chat({ messages: [{ role: "user", content: "Hallo 4" }] });
    assert.equal(r.status, 200);
    assert.equal(content(r), "SUBSCRIPTION");
    assert.equal(seen.length, 2);
  });

  it("request the API rejects (400): the subscription answers, the account stays usable", async () => {
    modes.loupz = "bad";
    const r = await chat({ stream: true, messages: [{ role: "user", content: "Hallo 6" }] });
    assert.equal(r.status, 200);
    assert.equal(content(r), "SUBSCRIPTION");
    assert.deepEqual(seen.map((s) => s.key), ["sk-test-loupz"]);
    const s = apiStatus() as { accounts: Array<Record<string, any>> };
    assert.equal(s.accounts.find((a) => a.name === "loupz")!.status, "ok");
  });

  it("key scoped to the organization without workspace: account paused, next account answers with its workspace", async () => {
    modes.loupz = "ws";
    const r = await chat({ stream: true, messages: [{ role: "user", content: "Hallo 7" }] });
    assert.equal(r.status, 200);
    assert.equal(content(r), "API=jungherz");
    assert.deepEqual(seen.map((s) => [s.key, s.ws]), [["sk-test-loupz", ""], ["sk-test-jungherz", "wrkspc_TestJungherz"]]);
    const s = apiStatus() as { accounts: Array<Record<string, any>> };
    assert.equal(s.accounts.find((a) => a.name === "loupz")!.status, "blocked");
    assert.equal(s.accounts.find((a) => a.name === "jungherz")!.workspace, "wrkspc_TestJungherz");
  });

  it("sub-first: the API is not called while subscriptions have headroom", async () => {
    process.env.API_ROUTING = "sub-first";
    const r = await chat({ stream: true, messages: [{ role: "user", content: "Hallo 5" }] });
    assert.equal(content(r), "SUBSCRIPTION");
    assert.equal(seen.length, 0);
  });

  it("invalid request (only a system message): 400 from the proxy, no API call", async () => {
    const r = await chat({ messages: [{ role: "system", content: "nur System" }] });
    assert.equal(r.status, 400);
    assert.equal(seen.length, 0);
  });
});
