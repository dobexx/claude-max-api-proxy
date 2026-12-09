/**
 * Token accounts get no numbers from /usage: they are polled with a tiny
 * Haiku request instead (rate_limit_event -> utilization + reset). A passed
 * reset makes a stale utilization unknown, so an idle account is planned
 * again. Fake CLI (CLAUDE_BIN), mode per "<dir>/mode":
 *   ok (default) -> rate_limit_event 95 % + success; counts calls in <dir>/pings
 *   revoked      -> error result "OAuth token has been revoked" / 401
 *   block        -> error result with the Cloudflare 403 text
 * No Claude subscription tokens are used.
 */

import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { _resetAccountsForTests, getAccount, pickAccount, setUtilization, markAuthFailed } from "./pool.js";
import { refreshAccount, pingAccount } from "./usage.js";

const FAKE_CLI = String.raw`#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const dir = process.env.CLAUDE_CONFIG_DIR || "";
let mode = "ok";
try { mode = fs.readFileSync(path.join(dir, "mode"), "utf8").trim(); } catch {}
const args = process.argv.slice(2);
if (args.includes("/usage")) { process.stdout.write("Total cost: $0.0000\n"); process.exit(0); }
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  fs.appendFileSync(path.join(dir, "pings"), "x");
  fs.writeFileSync(path.join(dir, "last-args"), JSON.stringify({ args, token: process.env.CLAUDE_CODE_OAUTH_TOKEN || null, input }));
  const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  if (mode === "revoked") {
    out({ type: "result", subtype: "success", is_error: true, result: "Failed to authenticate. API Error: 401 OAuth token has been revoked" });
    process.exit(1);
  }
  if (mode === "block") {
    out({ type: "result", subtype: "success", is_error: true, result: "Failed to authenticate. API Error: 403 Attention Required! | Cloudflare" });
    process.exit(1);
  }
  out({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", unifiedWindows: { seven_day: { utilization: 0.95, resetsAt: 1797159600, status: "allowed_warning" } } } });
  out({ type: "result", subtype: "success", is_error: false, result: "ok" });
  process.exit(0);
});
`;

const ENV = ["ACCOUNTS", "CLAUDE_BIN", "CLAUDE_OAUTH_TOKEN_ALPHA", "ACCOUNT_TOKEN_PING_MINUTES"];
const saved: Record<string, string | undefined> = {};
let tmp: string;
const dirOf = (n: string) => path.join(tmp, n);
const pings = (n: string) => {
  try {
    return fs.readFileSync(path.join(dirOf(n), "pings"), "utf8").length;
  } catch {
    return 0;
  }
};
const setMode = (n: string, m: string | null) =>
  m ? fs.writeFileSync(path.join(dirOf(n), "mode"), m) : fs.rmSync(path.join(dirOf(n), "mode"), { force: true });

before(() => {
  for (const k of ENV) saved[k] = process.env[k];
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "token-ping-"));
  const bin = path.join(tmp, "fake-claude");
  fs.writeFileSync(bin, FAKE_CLI, { mode: 0o755 });
  process.env.CLAUDE_BIN = bin;
  for (const n of ["alpha", "beta"]) fs.mkdirSync(dirOf(n));
  fs.writeFileSync(path.join(dirOf("beta"), ".credentials.json"), "{}");
  process.env.ACCOUNTS = `alpha=${dirOf("alpha")},beta=${dirOf("beta")}`;
});

after(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  _resetAccountsForTests();
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  // fresh account name each test, so the per-account ping clock starts empty
  process.env.CLAUDE_OAUTH_TOKEN_ALPHA = "sk-ant-oat01-fake";
  delete process.env.ACCOUNT_TOKEN_PING_MINUTES;
  setMode("alpha", null);
  fs.rmSync(path.join(dirOf("alpha"), "pings"), { force: true });
  _resetAccountsForTests();
});

describe("token accounts: usage via Haiku ping", { timeout: 30_000 }, () => {
  it("pings lean with the account's token and takes utilization and reset from it", async () => {
    const a = getAccount("alpha")!;
    await refreshAccount(a, true);
    assert.equal(a.status, "ok");
    assert.equal(a.utilization, 0.95);
    assert.equal(a.resetsAt, 1797159600_000);
    const last = JSON.parse(fs.readFileSync(path.join(dirOf("alpha"), "last-args"), "utf8"));
    assert.equal(last.token, "sk-ant-oat01-fake");
    for (const f of ["haiku", "--tools", "--setting-sources", "--strict-mcp-config", "--no-session-persistence", "--system-prompt"]) {
      assert.ok(last.args.includes(f), f);
    }
    assert.ok(last.input.length > 0);
  });

  it("pings at most once per interval unless forced", async () => {
    const a = getAccount("alpha")!;
    await refreshAccount(a, true);
    const n = pings("alpha");
    await refreshAccount(a);
    await refreshAccount(a);
    assert.equal(pings("alpha"), n, "no extra pings within the hour");
    await refreshAccount(a, true);
    assert.equal(pings("alpha"), n + 1);
  });

  it("a revoked token marks the account auth_failed, a working ping brings it back", async () => {
    const a = getAccount("alpha")!;
    setMode("alpha", "revoked");
    await refreshAccount(a, true);
    assert.equal(a.status, "auth_failed");
    setMode("alpha", null);
    await refreshAccount(a, true);
    assert.equal(a.status, "ok");
  });

  it("a Cloudflare block marks blocked, not auth_failed", async () => {
    const a = getAccount("alpha")!;
    setMode("alpha", "block");
    await refreshAccount(a, true);
    assert.equal(a.status, "blocked");
  });

  it("login accounts still use /usage, no ping", async () => {
    await refreshAccount(getAccount("beta")!, true);
    assert.equal(pings("beta"), 0);
  });

  it("pingAccount reports the rate limit info", async () => {
    const r = await pingAccount(getAccount("alpha")!);
    assert.equal(r.isError, false);
    assert.ok(r.rateLimit);
  });
});

describe("stale utilization after the window reset", () => {
  it("an account above the threshold is planned again once its reset has passed", () => {
    delete process.env.CLAUDE_OAUTH_TOKEN_ALPHA;
    fs.writeFileSync(path.join(dirOf("alpha"), ".credentials.json"), "{}");
    _resetAccountsForTests();
    const a = getAccount("alpha")!;
    const b = getAccount("beta")!;
    setUtilization(a, 0.96, Date.now() + 3600_000);
    setUtilization(b, 0.5, Date.now() + 86400_000);
    assert.equal(pickAccount(undefined)!.account.name, "beta");
    a.resetsAt = Date.now() - 1000; // window over
    assert.equal(pickAccount(undefined)!.account.name, "alpha", "utilization unknown (0) after the reset");
    assert.equal(a.utilization, null);
    fs.rmSync(path.join(dirOf("alpha"), ".credentials.json"));
  });

  it("keeps a failed login out even after a reset", () => {
    _resetAccountsForTests();
    const a = getAccount("alpha")!;
    setUtilization(a, 0.96, Date.now() - 1000);
    markAuthFailed(a, "test");
    assert.equal(pickAccount(undefined)!.account.name, "beta");
  });
});
