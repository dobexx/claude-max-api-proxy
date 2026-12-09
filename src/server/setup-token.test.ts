/**
 * Admin token setup (claude setup-token) end to end with a fake CLI:
 * start -> URL, complete -> token saved to <configDir>/.oauth-token (0600),
 * never in a response; /usage is checked with the new token; the account's
 * CLI then runs with it. Runs once directly and once under `script` (PTY).
 * No Claude subscription tokens are used.
 */

import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { startServer, stopServer } from "./index.js";
import { initApiKey, initAdminKey } from "./auth.js";
import { _resetTokenFlowForTests, cleanTerminal, extractSetupUrl } from "./setup-token.js";
import { _resetAccountsForTests, getAccount, authMethod, oauthTokenFile } from "../accounts/pool.js";
import { buildCliEnv } from "../subprocess/manager.js";

const API_KEY = "sk-test-api";
const ADMIN_KEY = "sk-test-admin";
const TOKEN = "sk-ant-oat01-TEST" + "x".repeat(90);

const FAKE_CLI = String.raw`#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
if (args.includes("/usage")) {
  if ((process.env.CLAUDE_CODE_OAUTH_TOKEN || "").startsWith("sk-ant-oat01-TEST"))
    process.stdout.write("Current week (all models): 55% used · resets Dec 13, 11am (UTC)\n");
  else process.stdout.write("Current week (all models): 10% used · resets Dec 13, 11am (UTC)\n");
  process.exit(0);
}
if (args.includes("haiku") && args.includes("stream-json")) {
  const ok = (process.env.CLAUDE_CODE_OAUTH_TOKEN || "").startsWith("sk-ant-oat01-TEST");
  const u = ok ? 0.55 : 0.1;
  process.stdout.write(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { seven_day: { utilization: u, resetsAt: Math.floor(Date.now() / 1000) + 86400 } } } }) + "\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" }) + "\n");
  process.exit(0);
}
if (args[0] === "setup-token") {
  if (process.env.FAKE_MARK) fs.writeFileSync(process.env.FAKE_MARK, process.env.CLAUDE_CODE_OAUTH_TOKEN ? "inherited" : "clean");
  process.stdout.write("\x1b[1mWelcome\x1b[0m\nBrowser didn't open? Use the url below to sign in\n");
  process.stdout.write("https://claude.ai/oauth/authorize?code=true&state=abc\nPaste code here if prompted > ");
  let buf = "";
  process.stdin.on("data", (c) => {
    buf += c.toString();
    const m = buf.match(/^([^\r\n]*)[\r\n]/);
    if (!m) return;
    if (m[1] === "good#state") {
      process.stdout.write("\n\x1b[32mLong-lived authentication token created:\x1b[0m\n\n" + ${JSON.stringify(TOKEN)} + "\n\nStore this token securely.\n");
      setTimeout(() => process.exit(0), 50);
    } else {
      process.stdout.write("\nOAuth error: invalid code\n");
      setTimeout(() => process.exit(1), 50);
    }
  });
  return;
}
process.exit(1);
`;

let tmp = "";
let server: Server;
let baseUrl = "";
const savedEnv = { ...process.env };
const auth = { Authorization: `Bearer ${ADMIN_KEY}`, "Content-Type": "application/json" };
const post = (p: string, body?: unknown) =>
  fetch(`${baseUrl}${p}`, { method: "POST", headers: auth, body: body ? JSON.stringify(body) : undefined });

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cmap-token-"));
  const bin = path.join(tmp, "claude");
  fs.writeFileSync(bin, FAKE_CLI, { mode: 0o755 });
  for (const n of ["alpha", "beta"]) {
    fs.mkdirSync(path.join(tmp, n));
    fs.writeFileSync(path.join(tmp, n, ".credentials.json"), "{}");
  }
  process.env.ACCOUNTS = `alpha=${path.join(tmp, "alpha")},beta=${path.join(tmp, "beta")}`;
  process.env.ACCOUNT_POLL_MINUTES = "0";
  process.env.CLAUDE_BIN = bin;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "global-should-not-leak";
  process.env.FAKE_MARK = path.join(tmp, "setup-env");
  process.env.PROXY_API_KEY = API_KEY;
  process.env.PROXY_ADMIN_KEY = ADMIN_KEY;
  delete process.env.CLAUDE_OAUTH_TOKEN_ALPHA;
  initApiKey();
  initAdminKey();
  _resetAccountsForTests();
  server = await startServer({ port: 0 });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  _resetTokenFlowForTests();
  await stopServer();
  _resetAccountsForTests();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.env = savedEnv;
});

beforeEach(() => {
  _resetTokenFlowForTests();
  fs.rmSync(path.join(tmp, "alpha", ".oauth-token"), { force: true });
});

describe("terminal output helpers", () => {
  it("strips escape sequences and finds the URL", () => {
    const raw = "\x1b7\x1b[2K\x1b[1mhi\x1b[0m\r\nhttps://claude.ai/oauth/authorize?x=1\x1b[0m\r\n\x1b]0;title\x07ok";
    assert.equal(cleanTerminal(raw), "hi\nhttps://claude.ai/oauth/authorize?x=1\nok");
    assert.equal(extractSetupUrl(raw), "https://claude.ai/oauth/authorize?x=1");
  });
});

const hasScript = spawnSync("sh", ["-c", "command -v script"]).status === 0;

for (const pty of ["off", "on"]) {
  describe(`admin token setup (PTY ${pty})`, { timeout: 30_000, skip: pty === "on" && !hasScript }, () => {
    beforeEach(() => {
      process.env.SETUP_TOKEN_PTY = pty;
    });

    it("start -> URL, complete -> token saved (0600), never returned, /usage checked", async () => {
      const r1 = await post("/admin/token/start?account=alpha");
      assert.equal(r1.status, 200);
      const b1 = (await r1.json()) as any;
      assert.equal(b1.url, "https://claude.ai/oauth/authorize?code=true&state=abc");
      assert.equal(b1.account, "alpha");

      const r2 = await post("/admin/token/complete", { code: "good#state" });
      const text = await r2.text();
      assert.equal(r2.status, 200, text);
      assert.doesNotMatch(text, /sk-ant-oat/);
      const b2 = JSON.parse(text);
      assert.equal(b2.state, "success");
      assert.equal(b2.token_source, "file");
      assert.equal(b2.usage_ok, true);
      assert.equal(b2.percent_used, 55);

      const a = getAccount("alpha")!;
      const file = oauthTokenFile(a);
      assert.equal(fs.readFileSync(file, "utf8").trim(), TOKEN);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(authMethod(a), "token");
      assert.equal(buildCliEnv(a.configDir).CLAUDE_CODE_OAUTH_TOKEN, TOKEN);
      assert.equal(buildCliEnv(getAccount("beta")!.configDir).CLAUDE_CODE_OAUTH_TOKEN, undefined);
      assert.equal(fs.readFileSync(process.env.FAKE_MARK!, "utf8"), "clean", "setup-token ran without inherited token");

      const acc = (await (await fetch(`${baseUrl}/admin/accounts`, { headers: auth })).json()) as any;
      const row = acc.accounts.find((x: any) => x.name === "alpha");
      assert.equal(row.auth, "token");
      assert.equal(row.token_source, "file");
      assert.doesNotMatch(JSON.stringify(acc), /sk-ant-oat/);

      const st = (await (await fetch(`${baseUrl}/admin/token/status`, { headers: auth })).json()) as any;
      assert.equal(st.state, "idle");

      const r3 = await fetch(`${baseUrl}/admin/token?account=alpha`, { method: "DELETE", headers: auth });
      const b3 = (await r3.json()) as any;
      assert.equal(b3.removed, true);
      assert.equal(fs.existsSync(file), false);
      assert.equal(authMethod(a), "login");
    });

    it("a wrong code fails cleanly and saves nothing", async () => {
      assert.equal((await post("/admin/token/start?account=alpha")).status, 200);
      const r = await post("/admin/token/complete", { code: "bad#code" });
      assert.equal(r.status, 502);
      const b = (await r.json()) as any;
      assert.equal(b.state, "failed");
      assert.match(b.detail, /invalid code/);
      assert.equal(fs.existsSync(oauthTokenFile(getAccount("alpha")!)), false);
    });
  });
}

describe("admin token setup: guards", () => {
  it("unknown account and complete without a flow are rejected", async () => {
    process.env.SETUP_TOKEN_PTY = "off";
    assert.equal((await post("/admin/token/start?account=nope")).status, 400);
    assert.equal((await post("/admin/token/complete", { code: "x" })).status, 409);
  });

  it("needs the admin key", async () => {
    const r = await fetch(`${baseUrl}/admin/token/start?account=alpha`, {
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}` },
    });
    assert.notEqual(r.status, 200);
  });
});
