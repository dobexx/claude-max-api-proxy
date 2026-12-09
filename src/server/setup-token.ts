/**
 * Admin endpoints: long-lived OAuth token per account via `claude setup-token`.
 *
 * A /login session ends after a fixed maximum lifetime; `claude setup-token`
 * issues a token valid for one year instead. The CLI prints that token only
 * once, in its terminal UI. This flow runs it inside the container and
 * stores the token straight into <configDir>/.oauth-token (0600, persistent
 * volume) - it never appears in a response, a log line or an env var:
 *
 *   1. POST /admin/token/start?account=<name>  -> URL to open in a browser
 *      (sign in with THAT account's Claude login)
 *   2. POST /admin/token/complete { code }     -> token saved, /usage checked
 *   3. GET  /admin/token/status, POST /admin/token/cancel
 *   4. DELETE /admin/token?account=<name>      -> remove the token file
 *      (the /login credentials take over again)
 *
 * setup-token renders an Ink UI and prints nothing without a terminal, so it
 * runs under `script` (pseudo terminal) when available (SETUP_TOKEN_PTY=off
 * spawns it directly - used by the tests).
 */

import type { Router, Response } from "express";
import { spawn, spawnSync, type ChildProcess } from "child_process";
import { mkdtempSync, rmSync } from "fs";
import os from "os";
import path from "path";
import { buildCliEnv, resolveClaudeBin } from "../subprocess/manager.js";
import {
  accountsEnabled,
  getAccount,
  markHealthy,
  oauthTokenSource,
  removeOAuthToken,
  saveOAuthToken,
  type AccountState,
} from "../accounts/pool.js";
import { refreshAccount } from "../accounts/usage.js";

type TokenState = "awaiting_code" | "verifying" | "success" | "failed";

interface TokenSession {
  state: TokenState;
  account: string;
  url: string | null;
  detail: string | null;
  startedAt: number;
  proc: ChildProcess | null;
  /** Raw terminal output - may contain the token: never logged or returned */
  buffer: string;
  tmpDir: string;
  timer: NodeJS.Timeout | null;
  onToken: ((token: string) => void) | null;
}

const FLOW_TIMEOUT_MS = 10 * 60_000;
const TOKEN_RE = /sk-ant-oat\d+-[A-Za-z0-9_-]{20,}/;
/** Token followed by a non-token character: the whole token has arrived */
const TOKEN_DONE_RE = /(sk-ant-oat\d+-[A-Za-z0-9_-]{20,})(?=[^A-Za-z0-9_-])/;

let session: TokenSession | null = null;

/** Terminal output without escape sequences and carriage returns */
export function cleanTerminal(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "") // OSC
    .replace(/\x1b\[[0-9;?<>=]*[ -\/]*[@-~]/g, "") // CSI
    .replace(/\x1b[@-Z\\-_78=>]/g, "") // other ESC sequences
    .replace(/\r/g, "");
}

/** Text safe for responses and logs: tokens masked */
function redact(text: string): string {
  return text.replace(/sk-ant-[A-Za-z0-9_-]+/g, "sk-ant-***");
}

export function extractSetupUrl(text: string): string | null {
  const m = cleanTerminal(text).match(/https:\/\/\S*oauth\S*/i);
  return m ? m[0] : null;
}

function hasScript(): boolean {
  if ((process.env.SETUP_TOKEN_PTY ?? "on").toLowerCase() === "off") return false;
  return spawnSync("sh", ["-c", "command -v script"], { stdio: "ignore" }).status === 0;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function endSession(s: TokenSession): void {
  if (s.timer) clearTimeout(s.timer);
  s.timer = null;
  if (s.proc) {
    const pid = s.proc.pid;
    try {
      if (pid) process.kill(-pid, "SIGKILL"); // whole group: script + claude
    } catch {
      s.proc.kill("SIGKILL");
    }
    s.proc = null;
  }
  s.buffer = "";
  s.onToken = null;
  rmSync(s.tmpDir, { recursive: true, force: true });
}

function fail(res: Response, status: number, message: string, code: string | null = null): void {
  res.status(status).json({ error: { message, type: status >= 500 ? "server_error" : "invalid_request_error", code } });
}

function resolveTokenAccount(name: string): AccountState | string {
  if (!accountsEnabled()) return "Token setup needs ACCOUNTS (multi-account mode); single mode: set CLAUDE_CODE_OAUTH_TOKEN";
  const a = getAccount(name.trim());
  return a ?? `Unknown account "${name}"`;
}

/**
 * Check the new token with a usage ping (a token gets no numbers from
 * /usage): does a request go through, and what utilization does it report?
 * No secrets in the result.
 */
async function verify(a: AccountState): Promise<{ usage_ok: boolean; percent_used: number | null; note?: string }> {
  await refreshAccount(a, true);
  if (a.status === "auth_failed" || a.status === "blocked") {
    return { usage_ok: false, percent_used: null, note: redact(a.detail ?? a.status).slice(0, 200) };
  }
  if (a.utilization === null) return { usage_ok: false, percent_used: null, note: "no utilization reported" };
  return { usage_ok: true, percent_used: Math.round(a.utilization * 100) };
}

export function registerSetupTokenRoutes(router: Router): void {
  router.post("/token/start", (req, res) => {
    const account = resolveTokenAccount(String(req.query.account || req.body?.account || ""));
    if (typeof account === "string") {
      fail(res, 400, account, "unknown_account");
      return;
    }
    if (session && Date.now() - session.startedAt < FLOW_TIMEOUT_MS && session.state === "awaiting_code") {
      if (session.account === account.name && session.url) {
        res.json({ state: session.state, account: session.account, url: session.url, note: "Flow already in progress" });
      } else {
        fail(res, 409, `A token setup for "${session.account}" is in progress - complete or cancel it first.`, "flow_in_progress");
      }
      return;
    }
    if (session) endSession(session);

    // Fresh, empty config dir: setup-token must not touch the account's
    // /login credentials, and no other token may be inherited
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "setup-token-"));
    const env = buildCliEnv(tmpDir);
    for (const k of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) delete env[k];
    env.TERM = "xterm";
    env.COLUMNS = "1000";

    let proc: ChildProcess;
    try {
      const { bin } = resolveClaudeBin();
      proc = hasScript()
        ? spawn("script", ["-q", "-f", "-c", `stty cols 1000 rows 50 2>/dev/null; exec ${shq(bin)} setup-token`, "/dev/null"], {
            stdio: ["pipe", "pipe", "pipe"],
            env,
            cwd: tmpDir,
            detached: true,
          })
        : spawn(bin, ["setup-token"], { stdio: ["pipe", "pipe", "pipe"], env, cwd: tmpDir, detached: true });
    } catch (err) {
      rmSync(tmpDir, { recursive: true, force: true });
      fail(res, 500, `Failed to start claude setup-token: ${String(err)}`);
      return;
    }

    const current: TokenSession = {
      state: "awaiting_code",
      account: account.name,
      url: null,
      detail: null,
      startedAt: Date.now(),
      proc,
      buffer: "",
      tmpDir,
      timer: null,
      onToken: null,
    };
    session = current;
    current.timer = setTimeout(() => {
      if (session !== current || current.state !== "awaiting_code") return;
      current.state = "failed";
      current.detail = "Timed out (10 min) - start again";
      endSession(current);
    }, FLOW_TIMEOUT_MS);
    current.timer.unref();

    proc.on("error", (err) => {
      if (session !== current) return;
      current.state = "failed";
      current.detail = `Failed to run claude setup-token: ${err.message}`;
      current.proc = null;
      console.error(`[Admin] Token setup spawn error: ${err.message}`);
    });

    const onData = (chunk: Buffer) => {
      if (session !== current) return;
      current.buffer += chunk.toString();
      if (current.buffer.length > 256 * 1024) current.buffer = current.buffer.slice(-128 * 1024);
      if (!current.url) {
        current.url = extractSetupUrl(current.buffer);
        if (current.url) console.log(`[Admin] Token setup URL ready (account ${current.account})`);
      }
      if (current.onToken) {
        const m = cleanTerminal(current.buffer).match(TOKEN_DONE_RE);
        if (m) current.onToken(m[1]);
      }
    };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);

    proc.on("close", (code) => {
      if (session !== current) return;
      current.proc = null;
      if (current.onToken) {
        const m = cleanTerminal(current.buffer).match(TOKEN_RE);
        if (m) {
          current.onToken(m[0]);
          return;
        }
      }
      if (current.state === "awaiting_code") {
        current.state = "failed";
        current.detail = `claude setup-token exited with code ${code}: ${redact(cleanTerminal(current.buffer)).replace(/\s+/g, " ").slice(-300)}`;
        if (current.onToken) current.onToken(""); // wake a waiting /complete
      }
    });

    const deadline = Date.now() + 15_000;
    const poll = setInterval(() => {
      if (session !== current) {
        clearInterval(poll);
        if (!res.headersSent) res.status(409).json({ state: "idle", note: "Token setup was cancelled or superseded" });
        return;
      }
      if (current.url || current.state === "failed" || Date.now() > deadline) {
        clearInterval(poll);
        if (current.state === "failed") {
          const detail = current.detail;
          endSession(current);
          fail(res, 502, detail || "claude setup-token failed");
        } else if (current.url) {
          res.json({
            state: current.state,
            account: current.account,
            url: current.url,
            instructions:
              `Open the URL, sign in with the Claude login of account "${current.account}", ` +
              "then POST the code to /admin/token/complete. The token is stored on the server only.",
          });
        } else {
          res.status(202).json({ state: current.state, url: null, note: "No URL yet - poll GET /admin/token/status" });
        }
      }
    }, 250);
  });

  router.post("/token/complete", (req, res) => {
    const current = session;
    if (!current || current.state !== "awaiting_code" || !current.proc) {
      fail(res, 409, "No token setup in progress. Call POST /admin/token/start first.", "no_flow");
      return;
    }
    const code = String(req.body?.code ?? "").trim();
    if (!code || /[\r\n]/.test(code)) {
      fail(res, 400, "Missing or invalid 'code' in request body.", "missing_code");
      return;
    }
    const account = getAccount(current.account);
    if (!account) {
      fail(res, 404, "Account no longer configured", "unknown_account");
      return;
    }

    const timeout = setTimeout(() => {
      if (session !== current || current.state !== "awaiting_code") return;
      current.state = "failed";
      current.detail = `No token received within 60 s: ${redact(cleanTerminal(current.buffer)).replace(/\s+/g, " ").slice(-300)}`;
      current.onToken?.("");
    }, 60_000);

    current.onToken = (token: string) => {
      current.onToken = null;
      clearTimeout(timeout);
      if (!token) {
        // failure already described in current.detail
        endSession(current);
        console.error(`[Admin] Token setup failed (account ${current.account})`);
        if (!res.headersSent) res.status(502).json({ state: "failed", account: current.account, detail: current.detail });
        return;
      }
      current.state = "verifying";
      try {
        saveOAuthToken(account, token);
      } catch (err) {
        current.state = "failed";
        current.detail = `Could not save the token: ${err instanceof Error ? err.message : String(err)}`;
        endSession(current);
        if (!res.headersSent) res.status(500).json({ state: "failed", account: current.account, detail: current.detail });
        return;
      }
      endSession(current); // drops the buffer with the token
      const source = oauthTokenSource(account);
      console.log(`[Admin] Long-lived token saved for account ${account.name} (active source: ${source})`);
      void verify(account).then((check) => {
        current.state = "success";
        current.detail = check.usage_ok
          ? `Token saved and active - /usage: ${check.percent_used} % used`
          : `Token saved - /usage check: ${check.note ?? "no numbers"}`;
        if (check.usage_ok) markHealthy(account);
        if (!res.headersSent) {
          res.json({
            state: "success",
            account: account.name,
            token_source: source,
            ...(source === "env" ? { note: "An env var token is set and takes precedence over the saved file" } : {}),
            ...check,
          });
        }
        if (session === current) session = null;
      });
    };

    // Type the code, then Enter (separately, so Ink does not see one paste)
    current.proc.stdin?.write(code);
    setTimeout(() => current.proc?.stdin?.write("\r"), 300);
  });

  router.get("/token/status", (_req, res) => {
    if (!session) {
      res.json({ state: "idle" });
      return;
    }
    res.json({
      state: session.state,
      account: session.account,
      url: session.url,
      detail: session.detail,
      expiresIn: Math.max(0, FLOW_TIMEOUT_MS - (Date.now() - session.startedAt)),
    });
  });

  router.post("/token/cancel", (_req, res) => {
    if (session) endSession(session);
    session = null;
    res.json({ state: "idle" });
  });

  router.delete("/token", (req, res) => {
    const account = resolveTokenAccount(String(req.query.account || req.body?.account || ""));
    if (typeof account === "string") {
      fail(res, 400, account, "unknown_account");
      return;
    }
    const removed = removeOAuthToken(account);
    if (removed) console.log(`[Admin] Long-lived token file removed for account ${account.name}`);
    void refreshAccount(account, true);
    res.json({ account: account.name, removed, token_source: oauthTokenSource(account) });
  });
}

/** For tests: drop any running flow */
export function _resetTokenFlowForTests(): void {
  if (session) endSession(session);
  session = null;
}
