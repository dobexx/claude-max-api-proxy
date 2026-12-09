/**
 * Expired /login sessions must not stay "ok" (seen 07.-09.12.2026: an
 * account was logged out for two days, /usage exited 0 with only the cost
 * overview, the proxy kept the last percentage and status "ok").
 *
 * Fake Claude CLI (CLAUDE_BIN): /usage prints percentages unless
 * "<dir>/mode" = "costonly" (cost overview only, exit 0, like the real CLI
 * without a valid login). No Claude subscription tokens are used.
 */

import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { _resetAccountsForTests, getAccount, loginInfo, setUtilization, markAuthFailed } from "./pool.js";
import { refreshAccount } from "./usage.js";
import { isAuthError } from "../subprocess/manager.js";

const FAKE_CLI = String.raw`#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const dir = process.env.CLAUDE_CONFIG_DIR || "";
let mode = "ok";
try { mode = fs.readFileSync(path.join(dir, "mode"), "utf8").trim(); } catch {}
if (process.argv.includes("/usage")) {
  if (mode === "costonly") process.stdout.write("Total cost: $0.0000\nTotal duration (API): 0s\n");
  else process.stdout.write("Current week (all models): 40% used · resets Dec 13, 11am (UTC)\n");
  process.exit(0);
}
process.exit(1);
`;

const ENV = ["ACCOUNTS", "CLAUDE_BIN", "CLAUDE_OAUTH_TOKEN_ALPHA"];
const saved: Record<string, string | undefined> = {};
let tmp: string;
const dirOf = (n: string) => path.join(tmp, n);

function writeCreds(n: string, oauth: Record<string, unknown>): void {
  fs.writeFileSync(path.join(dirOf(n), ".credentials.json"), JSON.stringify({ claudeAiOauth: oauth }));
}
const validCreds = (endsAt = Date.now() + 20 * 86400_000) => ({
  accessToken: "sk-ant-oat-test",
  refreshToken: "sk-ant-ort-test",
  expiresAt: Date.now() + 3600_000,
  refreshTokenExpiresAt: endsAt,
});
function setMode(n: string, mode: string | null): void {
  const f = path.join(dirOf(n), "mode");
  if (mode) fs.writeFileSync(f, mode);
  else fs.rmSync(f, { force: true });
}

before(() => {
  for (const k of ENV) saved[k] = process.env[k];
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "login-expiry-"));
  const bin = path.join(tmp, "fake-claude");
  fs.writeFileSync(bin, FAKE_CLI, { mode: 0o755 });
  process.env.CLAUDE_BIN = bin;
  fs.mkdirSync(dirOf("alpha"));
  fs.mkdirSync(dirOf("beta"));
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
  delete process.env.CLAUDE_OAUTH_TOKEN_ALPHA;
  for (const n of ["alpha", "beta"]) {
    writeCreds(n, validCreds());
    setMode(n, null);
  }
  _resetAccountsForTests();
});

describe("loginInfo", () => {
  it("reads the end of an active login", () => {
    const endsAt = Date.now() + 5 * 86400_000;
    writeCreds("alpha", validCreds(endsAt));
    assert.deepEqual(loginInfo(getAccount("alpha")!), { ended: null, endsAt });
  });

  it("detects loginEnded, empty tokens and a passed end", () => {
    writeCreds("alpha", { accessToken: "", refreshToken: "", loginEnded: "time_limit" });
    assert.equal(loginInfo(getAccount("alpha")!)!.ended, "time_limit");
    writeCreds("alpha", { accessToken: "", refreshToken: "" });
    assert.equal(loginInfo(getAccount("alpha")!)!.ended, "no access token");
    writeCreds("alpha", validCreds(Date.now() - 1000));
    assert.equal(loginInfo(getAccount("alpha")!)!.ended, "time_limit");
  });

  it("returns null without a readable credentials file", () => {
    fs.rmSync(path.join(dirOf("alpha"), ".credentials.json"));
    assert.equal(loginInfo(getAccount("alpha")!), null);
  });
});

describe("/usage without percentages", () => {
  it("marks an ended login auth_failed instead of keeping the old value", async () => {
    const a = getAccount("alpha")!;
    setUtilization(a, 0.73);
    writeCreds("alpha", { accessToken: "", refreshToken: "", loginEnded: "time_limit" });
    setMode("alpha", "costonly");
    await refreshAccount(a);
    assert.equal(a.status, "auth_failed");
    assert.match(a.detail ?? "", /time_limit/);
  });

  it("also with intact-looking credentials (the CLI is the judge)", async () => {
    const a = getAccount("alpha")!;
    setMode("alpha", "costonly");
    await refreshAccount(a);
    assert.equal(a.status, "auth_failed");
  });

  it("comes back by itself once /usage shows numbers again", async () => {
    const a = getAccount("alpha")!;
    markAuthFailed(a, "test");
    await refreshAccount(a);
    assert.equal(a.status, "ok");
    assert.equal(a.utilization, 0.4);
  });

  it("a token account is not marked failed just for missing numbers", async () => {
    process.env.CLAUDE_OAUTH_TOKEN_ALPHA = "tok";
    const a = getAccount("alpha")!;
    setUtilization(a, 0.2);
    setMode("alpha", "costonly");
    await refreshAccount(a);
    assert.equal(a.status, "ok");
    assert.equal(a.utilization, 0.2);
  });

  it("leaves the other account alone", async () => {
    setMode("alpha", "costonly");
    await refreshAccount(getAccount("alpha")!);
    await refreshAccount(getAccount("beta")!);
    assert.equal(getAccount("beta")!.status, "ok");
  });
});

describe("isAuthError: login lifetime messages", () => {
  it("recognizes 'Login reached its time limit' and 'Login expired'", () => {
    assert.equal(isAuthError("Login reached its time limit. Run /login.", 1), true);
    assert.equal(isAuthError("Error: Login expired", 1), true);
  });
});
