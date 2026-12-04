/**
 * Fixes taken over from upstream (wende/claude-max-api-proxy):
 *   - an unterminated final CLI line (no trailing newline) is still parsed
 *   - relogin: spawn errors are reported (502) instead of crashing the proxy
 *   - PROXY_ADMIN_KEY=off means "no dedicated admin key"
 *   - GET /stats (memory, uptime, running CLI processes), API key required
 *
 * Fake Claude CLI (CLAUDE_BIN); no Claude subscription tokens are used.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { startServer, stopServer } from "./index.js";
import { initApiKey, initAdminKey } from "./auth.js";
import { defaultClaudeConfigDir } from "../subprocess/manager.js";

const API_KEY = "sk-test-api";
const ADMIN_KEY = "sk-test-admin";

// Answers normally, but writes the final result event WITHOUT a trailing
// newline (as the CLI sometimes does when it exits right after it)
const FAKE_CLI = String.raw`#!/usr/bin/env node
let prompt = "";
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", () => {
  if (!prompt.trim()) { process.stderr.write("Error: Input must be provided\n"); process.exit(1); }
  const line = (o) => JSON.stringify(o);
  const ev = (event) => line({ type: "stream_event", event, session_id: "s", uuid: "u" });
  const text = "Antwort ohne Zeilenende";
  const out = [
    line({ type: "system", subtype: "init", model: "claude-haiku-4-5-20251001" }),
    ev({ type: "message_start", message: { model: "claude-haiku-4-5-20251001", usage: { input_tokens: 3, output_tokens: 0 } } }),
    ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
    ev({ type: "content_block_stop", index: 0 }),
    ev({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }),
    line({ type: "result", subtype: "success", is_error: false, result: text, num_turns: 1,
           usage: { input_tokens: 3, output_tokens: 4 }, session_id: "s" }),
  ].join("\n"); // note: no newline after the last line
  process.stdout.write(out, () => process.exit(0));
});
`;

let tmp = "";
let server: Server;
let baseUrl = "";
let bin = "";
const savedEnv = { ...process.env };

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cmap-safe-"));
  bin = path.join(tmp, "claude");
  fs.writeFileSync(bin, FAKE_CLI, { mode: 0o755 });
  const cfg = path.join(tmp, "claude-config");
  fs.mkdirSync(cfg);
  fs.writeFileSync(path.join(cfg, ".credentials.json"), "{}");
  delete process.env.ACCOUNTS;
  process.env.CLAUDE_BIN = bin;
  process.env.CLAUDE_CONFIG_DIR = cfg;
  process.env.PROXY_API_KEY = API_KEY;
  process.env.PROXY_ADMIN_KEY = ADMIN_KEY;
  process.env.TOOL_MODE = "mcp";
  initApiKey();
  initAdminKey();
  server = await startServer({ port: 0 });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await stopServer();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.env = savedEnv;
});

const auth = (key: string) => ({ Authorization: `Bearer ${key}`, "Content-Type": "application/json" });

async function chat(stream: boolean): Promise<Response> {
  return fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: auth(API_KEY),
    body: JSON.stringify({ model: "haiku", stream, messages: [{ role: "user", content: "Hallo" }] }),
  });
}

describe("unterminated final CLI line", { timeout: 30_000 }, () => {
  it("non-streaming: the result event without trailing newline is not lost", async () => {
    const r = await chat(false);
    assert.equal(r.status, 200);
    const b = (await r.json()) as any;
    assert.equal(b.choices[0].message.content, "Antwort ohne Zeilenende");
    assert.equal(b.usage.completion_tokens, 4);
  });

  it("streaming: ends with finish_reason and [DONE], no error", async () => {
    const r = await chat(true);
    const lines = (await r.text()).split("\n").filter((l) => l.startsWith("data: "));
    assert.equal(lines.at(-1), "data: [DONE]");
    const chunks = lines.filter((l) => l !== "data: [DONE]").map((l) => JSON.parse(l.slice(6)));
    assert.equal(chunks.some((c) => c.error), false);
    assert.equal(chunks.map((c) => c.choices?.[0]?.delta?.content || "").join(""), "Antwort ohne Zeilenende");
    assert.equal(chunks.some((c) => c.choices?.[0]?.finish_reason === "stop"), true);
  });
});

describe("GET /stats", { timeout: 30_000 }, () => {
  it("needs the API key", async () => {
    assert.equal((await fetch(`${baseUrl}/stats`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
  });

  it("reports memory, uptime and no running CLI process when idle", async () => {
    await chat(false); // a finished run must not stay counted
    const r = await fetch(`${baseUrl}/stats`, { headers: auth(API_KEY) });
    assert.equal(r.status, 200);
    const s = (await r.json()) as any;
    assert.equal(typeof s.uptime_seconds, "number");
    assert.ok(s.memory_mb.rss > 0);
    assert.equal(s.active_subprocesses, 0);
    assert.deepEqual(s.tool_runs, { active: 0, parked: 0 });
  });
});

describe("relogin spawn safety", { timeout: 30_000 }, () => {
  it("a missing CLI binary gives 502 instead of crashing the proxy", async () => {
    process.env.CLAUDE_BIN = path.join(tmp, "does-not-exist");
    try {
      const r = await fetch(`${baseUrl}/admin/relogin/start`, { method: "POST", headers: auth(ADMIN_KEY) });
      assert.equal(r.status, 502);
      const b = (await r.json()) as any;
      assert.match(b.error.message, /Failed to run claude auth login/);
    } finally {
      process.env.CLAUDE_BIN = bin;
    }
    // still alive and serving
    assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
    const r = await chat(false);
    assert.equal(r.status, 200);
    await fetch(`${baseUrl}/admin/relogin/cancel`, { method: "POST", headers: auth(ADMIN_KEY) });
  });
});

describe("admin key", () => {
  it("PROXY_ADMIN_KEY=off falls back to the API key; re-init clears an old admin key", async () => {
    process.env.PROXY_ADMIN_KEY = "off";
    try {
      assert.deepEqual(initAdminKey(), { configured: false, fallback: true });
      const withApi = await fetch(`${baseUrl}/admin/accounts`, { headers: auth(API_KEY) });
      assert.notEqual(withApi.status, 401);
      assert.notEqual(withApi.status, 403);
      const withOld = await fetch(`${baseUrl}/admin/accounts`, { headers: auth(ADMIN_KEY) });
      assert.equal(withOld.status, 401);
      const withOff = await fetch(`${baseUrl}/admin/accounts`, { headers: auth("off") });
      assert.equal(withOff.status, 401);
    } finally {
      process.env.PROXY_ADMIN_KEY = ADMIN_KEY;
      initAdminKey();
    }
  });
});

describe("default config dir", () => {
  it("uses os.homedir() when HOME is unset", () => {
    const saved = { cfg: process.env.CLAUDE_CONFIG_DIR, home: process.env.HOME, up: process.env.USERPROFILE };
    try {
      delete process.env.CLAUDE_CONFIG_DIR;
      delete process.env.HOME;
      delete process.env.USERPROFILE;
      const dir = defaultClaudeConfigDir();
      assert.ok(!dir.includes("undefined"));
      assert.equal(path.basename(dir), ".claude");
    } finally {
      process.env.CLAUDE_CONFIG_DIR = saved.cfg;
      if (saved.home !== undefined) process.env.HOME = saved.home;
      if (saved.up !== undefined) process.env.USERPROFILE = saved.up;
    }
  });
});

describe("invalid JSON body", { timeout: 30_000 }, () => {
  it("answers 400 without echoing or logging any part of the body", async () => {
    const logged: string[] = [];
    const origErr = console.error;
    console.error = (...a: unknown[]) => { logged.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")); };
    try {
      const r = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: auth(API_KEY),
        body: '{"messages": [PRIVATE-CHAT-TEXT',
      });
      assert.equal(r.status, 400);
      const text = await r.text();
      assert.doesNotMatch(text, /PRIVATE/);
      assert.equal(JSON.parse(text).error.code, "invalid_json");
    } finally {
      console.error = origErr;
    }
    assert.ok(logged.some((l) => l.includes("invalid JSON")));
    assert.ok(!logged.some((l) => l.includes("PRIVATE")), logged.join("\n"));
  });
});
