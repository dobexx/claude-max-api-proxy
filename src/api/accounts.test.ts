/**
 * API accounts: config, periods, ledger, routing decisions (fake clock, no network).
 */

import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { _resetAccountsForTests, getAccount, setUtilization } from "../accounts/pool.js";
import {
  _resetApiAccountsForTests,
  apiStatus,
  bindRoute,
  blockForCredit,
  currentPeriod,
  decideRoute,
  elapsedShare,
  getApiAccounts,
  pauseAccount,
  recordCost,
  saveApiLedger,
  spentInPeriod,
} from "./accounts.js";
import type { CallCost } from "./pricing.js";

const savedEnv = { ...process.env };
let tmp = "";
let now = Date.UTC(2026, 11, 6, 12);
const MIN = 60_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const usd = (v: number): CallCost => ({
  usd: v,
  tokens: { input: 10, output: 5, cacheRead: 100, cacheWrite5m: 0, cacheWrite1h: 20 },
  longContext: false,
});
const acc = (name: string) => getApiAccounts().find((a) => a.name === name)!;

function reset(env: Record<string, string | undefined> = {}): void {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(path.join(tmp, "api-ledger.json"), { force: true });
  _resetAccountsForTests();
  _resetApiAccountsForTests(() => now);
}

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cmap-api-acc-"));
  fs.mkdirSync(path.join(tmp, "sub"));
  fs.writeFileSync(path.join(tmp, "sub", ".credentials.json"), "{}");
  process.env.ACCOUNTS_DIR = tmp;
  process.env.ACCOUNTS = "sub";
  process.env.API_ACCOUNTS = "loupz,jungherz";
  process.env.ANTHROPIC_KEY_LOUPZ = "sk-ant-test-loupz";
  process.env.ANTHROPIC_KEY_JUNGHERZ = "sk-ant-test-jungherz";
  process.env.API_PERIOD_LOUPZ = "2026-11-13..2026-12-16";
  process.env.API_PERIOD_JUNGHERZ = "2026-11-30..2026-12-30";
});

after(() => {
  _resetApiAccountsForTests();
  _resetAccountsForTests();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.env = savedEnv;
});

beforeEach(() => {
  now = Date.UTC(2026, 11, 6, 12);
  reset({ API_ROUTING: undefined, API_BUDGET_JUNGHERZ: undefined });
});

describe("API account config", () => {
  it("names, keys, budgets; accounts without key are skipped; empty = off", () => {
    reset({ API_ACCOUNTS: "loupz,jungherz,nokey", API_BUDGET_JUNGHERZ: "150" });
    assert.deepEqual(getApiAccounts().map((a) => [a.name, a.budget]), [["loupz", 200], ["jungherz", 150]]);
    reset({ API_WORKSPACE_LOUPZ: "wrkspc_01Abc" });
    assert.equal(acc("loupz").workspace, "wrkspc_01Abc");
    assert.equal(acc("jungherz").workspace, undefined);
    reset({ API_WORKSPACE_LOUPZ: undefined, API_ACCOUNTS: "" });
    assert.equal(getApiAccounts().length, 0);
    assert.equal(decideRoute("k").account, null);
    reset({ API_ACCOUNTS: "loupz,jungherz" });
  });

  it("periods roll forward by months; without config: calendar month", () => {
    const p = currentPeriod(acc("loupz"));
    assert.deepEqual([day(p.start), day(p.end)], ["2026-11-13", "2026-12-16"]);
    now = Date.UTC(2026, 11, 20);
    const q = currentPeriod(acc("loupz"));
    assert.deepEqual([day(q.start), day(q.end)], ["2026-12-13", "2027-01-16"]);
    reset({ API_PERIOD_LOUPZ: undefined });
    const c = currentPeriod(acc("loupz"));
    assert.deepEqual([day(c.start), day(c.end)], ["2026-12-01", "2027-01-01"]);
    reset({ API_PERIOD_LOUPZ: "2026-11-13..2026-12-16" });
  });
});

describe("routing", () => {
  it("pace: expiring credit first, then the next account, then subscription", () => {
    const loupz = acc("loupz");
    const jungherz = acc("jungherz");
    assert.ok(Math.abs(elapsedShare(loupz) - 23.5 / 33) < 1e-9);
    let d = decideRoute("chat-a");
    assert.equal(d.account?.name, "loupz");
    assert.equal(d.reason, "below pace");

    recordCost(loupz, usd(150)); // pace loupz ~142 $
    d = decideRoute("chat-b");
    assert.equal(d.account?.name, "jungherz");

    recordCost(jungherz, usd(50)); // pace jungherz ~43 $
    d = decideRoute("chat-c");
    assert.equal(d.account, null);
    assert.equal(d.reason, "API ahead of pace");

    // subscriptions above the switch threshold: API takes over anyway
    setUtilization(getAccount("sub")!, 0.95);
    d = decideRoute("chat-d");
    assert.equal(d.account?.name, "loupz");
    assert.equal(d.reason, "subscriptions without headroom");
  });

  it("a warm chat keeps its route, a cold one is decided anew", () => {
    bindRoute("chat", acc("jungherz"));
    assert.deepEqual([decideRoute("chat").account?.name, decideRoute("chat").reason], ["jungherz", "sticky"]);
    now += 61 * MIN;
    assert.equal(decideRoute("chat").account?.name, "loupz");

    bindRoute("sub-chat", null);
    assert.equal(decideRoute("sub-chat").account, null);
    // task requests (no key) are never bound
    bindRoute(undefined, acc("jungherz"));
    assert.equal(decideRoute(undefined).account?.name, "loupz");
  });

  it("api-first:<pct> and sub-first", () => {
    reset({ API_ROUTING: "api-first:50" });
    recordCost(acc("loupz"), usd(99));
    assert.equal(decideRoute("a").account?.name, "loupz");
    recordCost(acc("loupz"), usd(2));
    assert.equal(decideRoute("b").account?.name, "jungherz");
    reset({ API_ROUTING: "sub-first" });
    assert.equal(decideRoute("c").account, null);
  });

  it("credit block until the period ends, failed accounts excluded per request", () => {
    blockForCredit(acc("loupz"), "402");
    assert.equal(decideRoute("x").account?.name, "jungherz");
    assert.equal(decideRoute("y", new Set(["jungherz"])).account, null);
    // new period 13.12.-16.01.: usable again (jungherz now expires first)
    now = Date.UTC(2026, 11, 16, 1);
    assert.equal(decideRoute("z").account?.name, "jungherz");
    assert.equal(decideRoute("z", new Set(["jungherz"])).account?.name, "loupz");
  });

  it("almost no credit left: account not used", () => {
    recordCost(acc("loupz"), usd(199.7));
    assert.equal(decideRoute("q").account?.name, "jungherz");
  });
});

describe("ledger and status", () => {
  it("survives a restart, holds numbers only, counts only the current period", () => {
    recordCost(acc("loupz"), usd(1.25));
    recordCost(acc("loupz"), usd(0.75));
    bindRoute("chat-hash", acc("loupz"));
    saveApiLedger();
    const file = fs.readFileSync(path.join(tmp, "api-ledger.json"), "utf8");
    assert.ok(!file.includes("sk-ant"));
    _resetApiAccountsForTests(() => now);
    assert.equal(spentInPeriod(acc("loupz")), 2);
    assert.equal(decideRoute("chat-hash").reason, "sticky");
    now = Date.UTC(2026, 11, 17);
    assert.equal(spentInPeriod(acc("loupz")), 0);
  });

  it("short pauses end with a restart, credit blocks do not", () => {
    pauseAccount(acc("loupz"), 60 * MIN, "key rejected");
    blockForCredit(acc("jungherz"), "402");
    saveApiLedger();
    _resetApiAccountsForTests(() => now);
    const s = apiStatus() as { accounts: Array<Record<string, any>> };
    assert.equal(s.accounts.find((a) => a.name === "loupz")!.status, "ok");
    assert.equal(s.accounts.find((a) => a.name === "jungherz")!.status, "blocked");
  });

  it("status per account", () => {
    recordCost(acc("jungherz"), usd(10));
    const s = apiStatus() as { enabled: boolean; routing: string; accounts: Array<Record<string, any>> };
    assert.equal(s.enabled, true);
    assert.equal(s.routing, "pace");
    const j = s.accounts.find((a) => a.name === "jungherz")!;
    assert.equal(j.spent_usd, 10);
    assert.equal(j.remaining_usd, 190);
    assert.equal(j.calls, 1);
    assert.deepEqual(j.period, { start: "2026-11-30", expires: "2026-12-30", from_config: true });
    assert.equal(j.status, "ok");
    assert.ok(!JSON.stringify(s).includes("sk-ant"));
  });
});
