/**
 * Subscription utilization per account via "claude --print /usage" (answered
 * by the CLI itself, costs no model tokens). Complements the rate_limit_event
 * the CLI emits with every request: polling keeps idle accounts up to date,
 * so new chats are placed on fresh numbers.
 */

import { execFile, spawn } from "child_process";
import os from "os";
import {
  getAccounts,
  hasCredentials,
  authMethod,
  loginInfo,
  setUtilization,
  markAuthFailed,
  markBlocked,
  markHealthy,
  observeRateLimit,
  setRecoveryHandler,
  authRecheckMs,
  type AccountState,
} from "./pool.js";
import { buildCliEnv, isAuthError, isUpstreamBlock } from "../subprocess/manager.js";

export interface UsageWindow {
  percent_used: number;
  resets?: string;
}

/**
 * Parse the plain-text output of "claude --print /usage". Lines (CLI 2.1.x):
 *   Current session: 3% used · resets Aug 16, 5:50pm (UTC)
 *   Current week (all models): 7% used · resets Aug 19, 9am (UTC)
 *   Current week (Fable): 0% used · resets Nov 11, 9am (UTC)
 * Extra segments are skipped - near the limit the CLI adds the position
 * in the week:
 *   Current week (all models): 95% used · day 3 of 7 · resets Dec 16, 9am (UTC)
 */
export function parseUsage(text: string): Record<string, unknown> {
  const result: Record<string, unknown> = { raw: text.trim() };
  const lineRe = /^(Current session|Current week(?: \(([^)]+)\))?)\s*:\s*(\d+)% used\b(.*)$/i;

  for (const line of text.split("\n")) {
    const m = line.trim().match(lineRe);
    if (!m) continue;
    const scope = m[2] ? m[2].toLowerCase().replace(/\s+/g, "_") : null;
    const key = m[1].toLowerCase().startsWith("current session")
      ? "session"
      : scope
        ? `week_${scope}`
        : "week_all_models";
    const w: UsageWindow = { percent_used: Number(m[3]) };
    const resets = m[4]
      .split("·")
      .map((part) => part.trim())
      .find((part) => /^resets\s/i.test(part));
    if (resets) w.resets = resets.replace(/^resets\s+/i, "").trim();
    result[key] = w;
  }
  return result;
}

/**
 * The binding limit: highest percentage of the session window (if the plan
 * has one) and the all-models week. Model-specific weeks (e.g. Fable) only
 * restrict that one model and are ignored.
 */
export function bindingPercent(data: Record<string, unknown>): number | null {
  let max: number | null = null;
  for (const key of ["session", "week_all_models"]) {
    const w = data[key] as UsageWindow | undefined;
    if (w && typeof w.percent_used === "number" && (max === null || w.percent_used > max)) {
      max = w.percent_used;
    }
  }
  return max;
}

const AUTH_TEXT_RE = /not logged in|please run \/login|auth(?:entication)? (?:failed|error)|could not be refreshed|expired/i;

/** Query one account. Resolves with the parsed data or rejects with the CLI's message. */
export function queryUsage(a: AccountState, timeoutMs = 20_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    execFile(
      process.env.CLAUDE_BIN || "claude",
      ["--print", "/usage"],
      { timeout: timeoutMs, maxBuffer: 64 * 1024, env: buildCliEnv(a.configDir) },
      (err, stdout, stderr) => {
        const out = `${stdout ?? ""}${stderr ?? ""}`.trim();
        if (err) {
          reject(new Error(out || err.message));
          return;
        }
        resolve(parseUsage(stdout.toString()));
      }
    );
  });
}

/** Warn this long before a /login session reaches its maximum lifetime */
const LOGIN_END_WARN_MS = 7 * 24 * 3600_000;
const lastEndWarning = new Map<string, number>();
const lastNoUsageWarning = new Map<string, number>();

function warnDaily(map: Map<string, number>, key: string, line: string): void {
  const now = Date.now();
  if (now - (map.get(key) ?? 0) < 24 * 3600_000) return;
  map.set(key, now);
  console.warn(line);
}

/** Log (once a day) when a /login session ends within a week. Log only. */
function warnLoginEnding(a: AccountState): void {
  if (authMethod(a) !== "login") return;
  const info = loginInfo(a);
  if (!info?.endsAt || info.ended) return;
  const left = info.endsAt - Date.now();
  if (left > LOGIN_END_WARN_MS) return;
  const days = Math.max(0, Math.floor(left / (24 * 3600_000)));
  warnDaily(
    lastEndWarning,
    a.name,
    `[Accounts] ${a.name}: login ends ${new Date(info.endsAt).toISOString()} (in ${days} days) - ` +
      `relogin via /admin/relogin/start?account=${a.name} or set a long-lived token`
  );
}

/**
 * /usage answered (exit 0) but without utilization lines. With /login
 * credentials that means the login is gone: the CLI then prints only the
 * cost overview. Keeping the last known numbers would leave a dead account
 * "ok" (seen: 2 days unnoticed). A long-lived token is only judged by
 * what /usage says, since there is no credentials file to look at.
 */
function handleMissingUsage(a: AccountState, raw: string): void {
  // Percent lines the parser did not understand (new CLI wording): the
  // numbers came from Anthropic, so the login works - never call that expired
  if (/\d+% used/i.test(raw)) {
    warnDaily(lastNoUsageWarning, a.name, `[Accounts] ${a.name}: /usage format not recognized - keeping the last known value`);
    return;
  }
  if (authMethod(a) === "login") {
    const info = loginInfo(a);
    markAuthFailed(
      a,
      info?.ended ? `login ended (${info.ended})` : "/usage returned no utilization - login probably expired"
    );
    return;
  }
  if (AUTH_TEXT_RE.test(raw)) {
    markAuthFailed(a, raw);
    return;
  }
  warnDaily(lastNoUsageWarning, a.name, `[Accounts] ${a.name}: /usage returned no utilization - keeping the last known value`);
}

/** How often token accounts are pinged (ACCOUNT_TOKEN_PING_MINUTES, default 60) */
export function tokenPingMs(): number {
  const v = parseFloat(process.env.ACCOUNT_TOKEN_PING_MINUTES ?? "60");
  return (Number.isFinite(v) && v >= 1 ? Math.min(v, 24 * 60) : 60) * 60_000;
}
/** Failed token accounts are re-pinged at most this often (not every minute: it costs a request) */
const TOKEN_RECHECK_MS = 5 * 60_000;
const lastPing = new Map<string, number>();

export interface PingResult {
  rateLimit: unknown;
  isError: boolean;
  text: string;
  exitCode: number | null;
}

/**
 * Minimal model request (Haiku, lean: no system prompt, no tools, no
 * settings, no MCP, no session file) for accounts where /usage shows no
 * numbers (long-lived token). Its rate_limit_event carries utilization and
 * reset time; an error result reveals a revoked token or an outage.
 */
export function pingAccount(a: AccountState, timeoutMs = 60_000): Promise<PingResult> {
  return new Promise((resolve) => {
    const args = [
      "--print", "--model", "haiku", "--output-format", "stream-json", "--verbose",
      "--system-prompt", "", "--tools", "", "--setting-sources", "",
      "--strict-mcp-config", "--no-session-persistence",
    ];
    let out = "";
    let err = "";
    let done = false;
    const proc = spawn(process.env.CLAUDE_BIN || "claude", args, {
      env: buildCliEnv(a.configDir),
      cwd: os.tmpdir(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const finish = (exitCode: number | null, extra = "") => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      let rateLimit: unknown = null;
      let isError = exitCode !== 0;
      let text = "";
      for (const line of out.split("\n")) {
        try {
          const j = JSON.parse(line);
          if (j?.type === "rate_limit_event") rateLimit = j.rate_limit_info;
          if (j?.type === "result") {
            isError = !!j.is_error;
            text = String(j.result ?? "");
          }
        } catch {
          // not a JSON line
        }
      }
      if (isError && !text) text = (err || extra || `exit ${exitCode}`).trim();
      resolve({ rateLimit, isError, text: text.slice(0, 500), exitCode });
    };
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      finish(null, "timeout");
    }, timeoutMs);
    proc.stdout?.on("data", (c: Buffer) => (out += c.toString()));
    proc.stderr?.on("data", (c: Buffer) => (err += c.toString()));
    proc.on("error", (e) => finish(null, e.message));
    proc.on("close", (code) => finish(code));
    proc.stdin?.on("error", () => {});
    proc.stdin?.end("Reply with ok");
  });
}

/** Token account: update its state from a ping. Never throws. */
async function refreshByPing(a: AccountState): Promise<void> {
  lastPing.set(a.name, Date.now());
  const r = await pingAccount(a);
  if (r.rateLimit) observeRateLimit(a, r.rateLimit);
  if (!r.isError) {
    if (a.status === "auth_failed" || a.status === "blocked") markHealthy(a);
    return;
  }
  if (isUpstreamBlock(r.text)) markBlocked(a, r.text);
  else if (isAuthError(r.text, r.exitCode) || AUTH_TEXT_RE.test(r.text)) markAuthFailed(a, r.text);
  else console.warn(`[Accounts] ${a.name}: usage ping failed - ${r.text.replace(/\s+/g, " ").slice(0, 200)}`);
  // limit texts are covered by the rate_limit_event (observeRateLimit)
}

/**
 * Poll one account and update its state. Never throws.
 * Token accounts are pinged at most every ACCOUNT_TOKEN_PING_MINUTES unless
 * `force` (admin refresh, token setup, window reset).
 */
export async function refreshAccount(a: AccountState, force = false): Promise<void> {
  if (!hasCredentials(a)) return;
  if (authMethod(a) === "token") {
    const since = Date.now() - (lastPing.get(a.name) ?? 0);
    const interval = a.status === "ok" ? tokenPingMs() : TOKEN_RECHECK_MS;
    if (force || since >= interval) await refreshByPing(a);
    return;
  }
  try {
    const data = await queryUsage(a);
    const p = bindingPercent(data);
    if (p !== null) {
      setUtilization(a, p / 100);
      // The usage numbers came from Anthropic: login works, no outage block
      if (a.status === "auth_failed" || a.status === "blocked") markHealthy(a);
      warnLoginEnding(a);
    } else {
      handleMissingUsage(a, String(data.raw ?? ""));
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isUpstreamBlock(msg)) markBlocked(a, msg);
    else if (AUTH_TEXT_RE.test(msg)) markAuthFailed(a, msg);
    // other failures (timeout, network): keep the last known numbers
  }
}

export async function refreshAll(): Promise<void> {
  await Promise.all(getAccounts().map((a) => refreshAccount(a)));
}

let pollTimer: NodeJS.Timeout | null = null;
let recheckTimer: NodeJS.Timeout | null = null;

/**
 * Accounts marked "login invalid" are checked again every minute: a short
 * outage at Anthropic may look like a login failure, and the account should
 * come back on its own once it works again (a real expired login stays
 * auth_failed until the relogin). Costs no tokens (/usage).
 */
export async function recheckFailedLogins(): Promise<void> {
  const now = Date.now();
  const due = getAccounts().filter(
    (a) =>
      hasCredentials(a) &&
      (a.status === "auth_failed" || (a.status === "blocked" && (a.limitedUntil ?? 0) <= now))
  );
  await Promise.all(due.map((a) => refreshAccount(a)));
}

/** Start periodic polling (ACCOUNT_POLL_MINUTES, default 10, 0 = off) */
export function startUsagePolling(): void {
  if (pollTimer || recheckTimer || getAccounts().length === 0) return;
  setRecoveryHandler((a) => void refreshAccount(a, true));
  const minutes = parseFloat(process.env.ACCOUNT_POLL_MINUTES ?? "10");
  void refreshAll();
  const recheck = authRecheckMs();
  if (recheck > 0) {
    recheckTimer = setInterval(() => void recheckFailedLogins(), Math.max(10_000, recheck));
    recheckTimer.unref();
  }
  if (!Number.isFinite(minutes) || minutes <= 0) return;
  pollTimer = setInterval(() => void refreshAll(), Math.max(1, minutes) * 60_000);
  pollTimer.unref();
}

export function stopUsagePolling(): void {
  if (pollTimer) clearInterval(pollTimer);
  if (recheckTimer) clearInterval(recheckTimer);
  pollTimer = null;
  recheckTimer = null;
}
