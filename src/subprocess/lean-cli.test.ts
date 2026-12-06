/**
 * CLI_LEAN (default on): the CLI runs like a plain model call - no built-in
 * tools, no Claude Code system prompt, no settings files - and never sees the
 * proxy's own secrets. Fake CLI (CLAUDE_BIN) records argv, the system prompt
 * file and the names of its env vars - no subscription tokens.
 */

import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { ClaudeSubprocess, buildCliEnv } from "./manager.js";
import { isLeanCli } from "../adapter/system-prompt.js";

const FAKE_CLI = String.raw`#!/usr/bin/env node
const fs = require("fs");
let stdin = "";
process.stdin.on("data", (c) => (stdin += c));
process.stdin.on("end", () => {
  const args = process.argv.slice(2);
  const i = args.indexOf("--system-prompt-file");
  fs.writeFileSync(process.env.FAKE_RECORD, JSON.stringify({
    args,
    promptFile: i >= 0 ? fs.readFileSync(args[i + 1], "utf8") : null,
    envKeys: Object.keys(process.env),
  }));
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false,
    result: "ok", num_turns: 1, usage: { input_tokens: 1, output_tokens: 1 }, session_id: "s" }) + "\n");
});
`;

type StartOptions = Parameters<ClaudeSubprocess["start"]>[1];
type Record_ = { args: string[]; promptFile: string | null; envKeys: string[] };

const savedEnv = { ...process.env };
let tmpDir: string;
let recordFile: string;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmap-lean-test-"));
  const bin = path.join(tmpDir, "claude");
  fs.writeFileSync(bin, FAKE_CLI, { mode: 0o755 });
  recordFile = path.join(tmpDir, "record.json");
  process.env.CLAUDE_BIN = bin;
  process.env.FAKE_RECORD = recordFile;
  process.env.THINKING_DISPLAY = "off";
  delete process.env.CLI_LEAN;
});

afterEach(() => {
  delete process.env.CLI_LEAN;
  delete process.env.OPENCLAW_TOOL_MAPPING;
});

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.env = savedEnv;
});

async function run(opts: Partial<StartOptions> = {}): Promise<Record_> {
  const sp = new ClaudeSubprocess();
  const closed = new Promise<void>((resolve) => sp.on("close", () => resolve()));
  await sp.start("Hallo", { model: "haiku", ...opts } as StartOptions);
  await closed;
  return JSON.parse(fs.readFileSync(recordFile, "utf8")) as Record_;
}

/** Value after a flag ("" for an empty argument), undefined if the flag is absent */
function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

describe("CLI_LEAN parsing", () => {
  it("defaults to on; off/0/false/no/none turn it off", () => {
    assert.equal(isLeanCli(), true);
    for (const v of ["off", "0", "false", "no", "none", " OFF "]) {
      process.env.CLI_LEAN = v;
      assert.equal(isLeanCli(), false, v);
    }
    process.env.CLI_LEAN = "on";
    assert.equal(isLeanCli(), true);
  });
});

describe("lean CLI (default)", { timeout: 30_000 }, () => {
  it("no built-in tools, no settings files, empty system prompt without a client prompt", async () => {
    const r = await run();
    assert.equal(flag(r.args, "--tools"), "");
    assert.equal(flag(r.args, "--setting-sources"), "");
    assert.equal(flag(r.args, "--system-prompt"), "");
    assert.ok(!r.args.includes("--append-system-prompt"));
    assert.ok(!r.args.includes("--append-system-prompt-file"));
  });

  it("the client system prompt replaces Claude Code's - also with SYSTEM_PROMPT_MODE=append", async () => {
    const r = await run({ systemPrompt: "Antworte immer auf Deutsch.", systemPromptMode: "append" });
    assert.equal(r.promptFile, "Antworte immer auf Deutsch.");
    assert.ok(!r.args.includes("--append-system-prompt-file"));
    assert.ok(!r.args.includes("--system-prompt"));
  });

  it("no OpenClaw tool mapping, even when it is enabled", async () => {
    process.env.OPENCLAW_TOOL_MAPPING = "on";
    const r = await run();
    assert.ok(!r.args.includes("--append-system-prompt"));
  });

  it("client tools still reach the model through the MCP bridge", async () => {
    const cfg = path.join(tmpDir, "bridge.json");
    fs.writeFileSync(cfg, "{}");
    const r = await run({ disableBuiltinTools: true, mcpConfigPath: cfg });
    assert.equal(flag(r.args, "--mcp-config"), cfg);
    assert.equal(r.args.filter((a) => a === "--tools").length, 1);
  });
});

describe("CLI_LEAN=off keeps the agent behavior", { timeout: 30_000 }, () => {
  it("built-in tools stay, no --setting-sources, append stays append", async () => {
    process.env.CLI_LEAN = "off";
    const r = await run({ systemPrompt: "X", systemPromptMode: "append" });
    assert.ok(!r.args.includes("--tools"));
    assert.ok(!r.args.includes("--setting-sources"));
    assert.ok(!r.args.includes("--system-prompt"));
    assert.ok(r.args.includes("--append-system-prompt-file"));
  });
});

describe("proxy secrets never reach the CLI", { timeout: 30_000 }, () => {
  it("drops PROXY_API_KEY, PROXY_ADMIN_KEY and ANTHROPIC_KEY_*, keeps the rest", async () => {
    const secrets = ["PROXY_API_KEY", "PROXY_ADMIN_KEY", "ANTHROPIC_KEY_LOUPZ"];
    for (const k of secrets) process.env[k] = "test-secret";
    process.env.CMAP_TEST_KEEP = "1";
    try {
      const env = buildCliEnv("/tmp/cmap-test-config");
      for (const k of secrets) assert.equal(env[k], undefined, k);
      assert.equal(env.CMAP_TEST_KEEP, "1");
      assert.equal(env.CLAUDE_CONFIG_DIR, "/tmp/cmap-test-config");

      const r = await run();
      for (const k of secrets) assert.ok(!r.envKeys.includes(k), k);
      assert.ok(r.envKeys.includes("CMAP_TEST_KEEP"));
    } finally {
      for (const k of secrets) delete process.env[k];
      delete process.env.CMAP_TEST_KEEP;
    }
  });
});
