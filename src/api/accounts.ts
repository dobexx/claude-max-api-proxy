/**
 * API accounts: Anthropic Console organizations used through the Messages
 * API next to the subscription accounts (CLI).
 *
 *   API_ACCOUNTS=loupz,jungherz        main switch - empty = off (default)
 *   ANTHROPIC_KEY_<NAME>               API key of the account
 *   API_WORKSPACE_<NAME>=wrkspc_...    workspace for a key scoped to the
 *                                      organization (sent as
 *                                      anthropic-workspace-id); not needed
 *                                      for a key scoped to one workspace
 *   API_BUDGET_<NAME>                  USD per period (default 200)
 *   API_PERIOD_<NAME>=2026-11-13..2026-12-16
 *                                      grant date .. expiry date; rolled
 *                                      forward by whole months once expired.
 *                                      Without: the current calendar month.
 *   API_ROUTING=pace | api-first:<pct> | sub-first     (default pace)
 *
 * pace:      use an account while its spend stays below
 *            budget x elapsed share of its period - spreads the credit over
 *            the period, expiring credit first
 * api-first: use the API until <pct> % of the budget is spent
 * sub-first: use the API only when no subscription has headroom
 * In every mode the API also takes over when no subscription has headroom.
 *
 * Ledger (ACCOUNTS_DIR/api-ledger.json): cost and token counts per account
 * and UTC day, credit blocks, chat -> route bindings (hashes). Numbers only,
 * never content.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "fs";
import path from "path";
import { accountsDir, accountsEnabled, getAccounts, hasCredentials, stickyMs, switchThreshold } from "../accounts/pool.js";
import { defaultClaudeConfigDir } from "../subprocess/manager.js";
import { ThinkingStore } from "./thinking-store.js";
import type { CallCost } from "./pricing.js";

export interface ApiAccount {
  name: string;
  key: string;
  /** anthropic-workspace-id (API_WORKSPACE_<NAME>) */
  workspace?: string;
  budget: number;
  /** Configured period (before rolling forward) */
  periodStart: number;
  periodEnd: number;
  /** false: no API_PERIOD given - calendar months */
  explicitPeriod: boolean;
}

export type RoutingMode = { type: "pace" } | { type: "api-first"; percent: number } | { type: "sub-first" };

interface DayEntry {
  usd: number;
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

interface Block {
  until: number;
  reason: string;
  /** Short pause (rate limit, overload, key or workspace problem) - not restored after a restart */
  transient?: boolean;
}

interface RouteBinding {
  /** "sub" or the API account name */
  route: string;
  lastUsed: number;
}

interface LedgerFile {
  version: 1;
  days: Record<string, Record<string, DayEntry>>;
  blocks: Record<string, Block>;
  bindings: Record<string, RouteBinding>;
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_DAYS = 120;
/** Below this remaining credit an account is not used for new requests */
const MIN_REMAINING_USD = 0.5;

let accounts: ApiAccount[] | null = null;
let ledger: LedgerFile | null = null;
let saveTimer: NodeJS.Timeout | null = null;
let clock: () => number = Date.now;

/** Thinking blocks of API answers (memory only, scoped per API account) */
export const thinkingStore = new ThinkingStore();

// ─── Config ─────────────────────────────────────────────────────────

const envKey = (prefix: string, name: string) => `${prefix}${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;

/** Name of the workspace variable of an account (for hints in the log) */
export const workspaceEnvName = (name: string) => envKey("API_WORKSPACE_", name);

function parseDay(s: string): number | null {
  const m = s.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(t) ? t : null;
}

/** Same day of month, `n` months later (clamped to the month's last day) */
export function addMonths(ms: number, n: number): number {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + n;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Date.UTC(y, m, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes());
}

function parseAccounts(): ApiAccount[] {
  const raw = (process.env.API_ACCOUNTS ?? "").trim();
  if (!raw || ["off", "0", "false", "no", "none"].includes(raw.toLowerCase())) return [];
  const out: ApiAccount[] = [];
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (!NAME_RE.test(part) || out.some((a) => a.name === part)) {
      console.error(`[API] Ignoring invalid or duplicate API account name "${part}"`);
      continue;
    }
    const key = (process.env[envKey("ANTHROPIC_KEY_", part)] ?? "").trim();
    if (!key) {
      console.error(`[API] ${part}: ${envKey("ANTHROPIC_KEY_", part)} is not set - account skipped`);
      continue;
    }
    const b = Number(process.env[envKey("API_BUDGET_", part)]);
    const budget = Number.isFinite(b) && b > 0 ? b : 200;
    const periodRaw = (process.env[envKey("API_PERIOD_", part)] ?? "").trim();
    let periodStart = 0;
    let periodEnd = 0;
    let explicitPeriod = false;
    if (periodRaw) {
      const [s, e] = periodRaw.split("..");
      const start = s ? parseDay(s) : null;
      const end = e ? parseDay(e) : null;
      if (start !== null && end !== null && end > start) {
        periodStart = start;
        periodEnd = end;
        explicitPeriod = true;
      } else {
        console.error(`[API] ${part}: invalid ${envKey("API_PERIOD_", part)} "${periodRaw}" (expected YYYY-MM-DD..YYYY-MM-DD) - using calendar months`);
      }
    }
    const workspace = (process.env[workspaceEnvName(part)] ?? "").trim();
    if (workspace && !/^wrkspc_[A-Za-z0-9]+$/.test(workspace)) {
      console.error(`[API] ${part}: ${workspaceEnvName(part)} does not look like a workspace ID (wrkspc_...) - sent anyway`);
    }
    out.push({ name: part, key, ...(workspace ? { workspace } : {}), budget, periodStart, periodEnd, explicitPeriod });
  }
  return out;
}

export function getApiAccounts(): ApiAccount[] {
  if (!accounts) accounts = parseAccounts();
  return accounts;
}

export function apiAccountsEnabled(): boolean {
  return getApiAccounts().length > 0;
}

export function getRoutingMode(): RoutingMode {
  const raw = (process.env.API_ROUTING ?? "pace").trim().toLowerCase();
  if (raw === "sub-first") return { type: "sub-first" };
  const m = raw.match(/^api-first(?::(\d{1,3}))?$/);
  if (m) return { type: "api-first", percent: Math.min(100, Math.max(0, Number(m[1] ?? 100))) };
  if (raw !== "pace") console.error(`[API] Unknown API_ROUTING "${process.env.API_ROUTING}" - using pace`);
  return { type: "pace" };
}

export function routingLabel(mode: RoutingMode = getRoutingMode()): string {
  return mode.type === "api-first" ? `api-first:${mode.percent}` : mode.type;
}

// ─── Period and spend ───────────────────────────────────────────────

/** Current period of an account (rolled forward by months; calendar month without config) */
export function currentPeriod(a: ApiAccount, now = clock()): { start: number; end: number } {
  if (!a.explicitPeriod) {
    const d = new Date(now);
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    return { start, end: addMonths(start, 1) };
  }
  let start = a.periodStart;
  let end = a.periodEnd;
  for (let i = 0; end <= now && i < 1200; i++) {
    start = addMonths(a.periodStart, i + 1);
    end = addMonths(a.periodEnd, i + 1);
  }
  return { start, end };
}

const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function ledgerFile(): string {
  return path.join(accountsDir(), "api-ledger.json");
}

function getLedger(): LedgerFile {
  if (ledger) return ledger;
  ledger = { version: 1, days: {}, blocks: {}, bindings: {} };
  try {
    const data = JSON.parse(readFileSync(ledgerFile(), "utf8")) as Partial<LedgerFile>;
    if (data && typeof data === "object") {
      ledger.days = data.days && typeof data.days === "object" ? data.days : {};
      // Short pauses end with a restart (a corrected setting applies at once); credit blocks stay
      ledger.blocks =
        data.blocks && typeof data.blocks === "object"
          ? Object.fromEntries(Object.entries(data.blocks).filter(([, b]) => b && typeof b === "object" && !b.transient))
          : {};
      ledger.bindings = data.bindings && typeof data.bindings === "object" ? data.bindings : {};
    }
  } catch {
    // no ledger yet
  }
  return ledger;
}

/** USD spent in the account's current period */
export function spentInPeriod(a: ApiAccount, now = clock()): number {
  const { start, end } = currentPeriod(a, now);
  const from = dayKey(start);
  const to = dayKey(end);
  let sum = 0;
  for (const [day, e] of Object.entries(getLedger().days[a.name] ?? {})) {
    if (day >= from && day < to) sum += e.usd;
  }
  return sum;
}

/** Share of the period that has passed, 0..1 */
export function elapsedShare(a: ApiAccount, now = clock()): number {
  const { start, end } = currentPeriod(a, now);
  return Math.min(1, Math.max(0, (now - start) / (end - start)));
}

export function recordCost(a: ApiAccount, cost: CallCost, now = clock()): void {
  const l = getLedger();
  const days = (l.days[a.name] ??= {});
  const e = (days[dayKey(now)] ??= { usd: 0, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  e.usd += cost.usd;
  e.calls += 1;
  e.input += cost.tokens.input;
  e.output += cost.tokens.output;
  e.cacheRead += cost.tokens.cacheRead;
  e.cacheWrite += cost.tokens.cacheWrite5m + cost.tokens.cacheWrite1h;
  scheduleSave();
}

// ─── Blocks ─────────────────────────────────────────────────────────

/** Credit gone: skip the account until its period ends (then a new grant applies) */
export function blockForCredit(a: ApiAccount, reason: string, now = clock()): void {
  const until = currentPeriod(a, now).end;
  getLedger().blocks[a.name] = { until, reason };
  console.error(`[API] ${a.name}: credit exhausted (${reason}) - subscriptions only until ${dayKey(until)}`);
  scheduleSave();
}

/** Short pause (rate limit, overload, invalid key) */
export function pauseAccount(a: ApiAccount, ms: number, reason: string, now = clock()): void {
  const l = getLedger();
  const until = now + ms;
  if ((l.blocks[a.name]?.until ?? 0) >= until) return;
  l.blocks[a.name] = { until, reason, transient: true };
  console.error(`[API] ${a.name}: paused for ${Math.round(ms / 1000)} s (${reason})`);
  scheduleSave();
}

function blockOf(a: ApiAccount, now: number): Block | null {
  const l = getLedger();
  const b = l.blocks[a.name];
  if (!b) return null;
  if (b.until <= now) {
    delete l.blocks[a.name];
    scheduleSave();
    return null;
  }
  return b;
}

// ─── Routing ────────────────────────────────────────────────────────

/** Accounts that may take a request now, the one expiring first first */
function usableAccounts(now: number): ApiAccount[] {
  return getApiAccounts()
    .filter((a) => !blockOf(a, now) && a.budget - spentInPeriod(a, now) >= MIN_REMAINING_USD)
    .sort((x, y) => currentPeriod(x, now).end - currentPeriod(y, now).end);
}

/** Single-account mode: the default config dir holds a login */
function singleLoggedIn(): boolean {
  const dir = defaultClaudeConfigDir();
  try {
    return !!dir && existsSync(dir) && readdirSync(dir).some((f) => f.endsWith(".json"));
  } catch {
    return false;
  }
}

/** Some subscription account can still take requests below the switch threshold */
export function subscriptionHasHeadroom(): boolean {
  if (!accountsEnabled()) return singleLoggedIn();
  const t = switchThreshold();
  return getAccounts().some((a) => a.status === "ok" && hasCredentials(a) && (a.utilization ?? 0) < t);
}

/** Some subscription account is usable at all */
export function subscriptionUsable(): boolean {
  if (!accountsEnabled()) return singleLoggedIn();
  return getAccounts().some((a) => a.status === "ok" && hasCredentials(a));
}

export interface RouteDecision {
  /** API account, or null = subscription (CLI) */
  account: ApiAccount | null;
  reason: string;
}

function withinShare(a: ApiAccount, mode: RoutingMode, now: number): boolean {
  const spent = spentInPeriod(a, now);
  if (mode.type === "pace") return spent < a.budget * elapsedShare(a, now);
  if (mode.type === "api-first") return spent < (a.budget * mode.percent) / 100;
  return false;
}

/**
 * API account or subscription for a request. `key` is the chat fingerprint
 * (undefined for OpenWebUI task requests - never bound). `exclude` lists API
 * accounts that already failed for this request.
 */
export function decideRoute(key: string | undefined, exclude: ReadonlySet<string> = new Set()): RouteDecision {
  if (!apiAccountsEnabled()) return { account: null, reason: "API accounts off" };
  const now = clock();
  const usable = usableAccounts(now).filter((a) => !exclude.has(a.name));
  if (usable.length === 0) return { account: null, reason: "no API credit available" };

  // A warm chat stays where its prompt cache is
  const bound = key ? getLedger().bindings[key] : undefined;
  if (bound && now - bound.lastUsed < stickyMs()) {
    if (bound.route === "sub") {
      if (subscriptionUsable()) return { account: null, reason: "sticky (subscription)" };
    } else {
      const a = usable.find((x) => x.name === bound.route);
      if (a) return { account: a, reason: "sticky" };
    }
  }

  const mode = getRoutingMode();
  if (mode.type !== "sub-first") {
    const a = usable.find((x) => withinShare(x, mode, now));
    if (a) return { account: a, reason: mode.type === "pace" ? "below pace" : `below ${mode.percent} %` };
  }
  if (!subscriptionHasHeadroom()) return { account: usable[0], reason: "subscriptions without headroom" };
  return { account: null, reason: mode.type === "sub-first" ? "sub-first" : mode.type === "pace" ? "API ahead of pace" : "API share used" };
}

/** Remember where a chat runs (null = subscription) */
export function bindRoute(key: string | undefined, account: ApiAccount | null): void {
  if (!key || !apiAccountsEnabled()) return;
  getLedger().bindings[key] = { route: account ? account.name : "sub", lastUsed: clock() };
  scheduleSave();
}

// ─── Status ─────────────────────────────────────────────────────────

export function apiStatus(now = clock()): Record<string, unknown> {
  const round = (v: number) => Math.round(v * 100) / 100;
  return {
    enabled: apiAccountsEnabled(),
    routing: routingLabel(),
    accounts: getApiAccounts().map((a) => {
      const { start, end } = currentPeriod(a, now);
      const spent = spentInPeriod(a, now);
      const block = blockOf(a, now);
      const calls = Object.entries(getLedger().days[a.name] ?? {})
        .filter(([d]) => d >= dayKey(start) && d < dayKey(end))
        .reduce((n, [, e]) => n + e.calls, 0);
      return {
        name: a.name,
        ...(a.workspace ? { workspace: a.workspace } : {}),
        budget_usd: a.budget,
        spent_usd: round(spent),
        remaining_usd: round(Math.max(0, a.budget - spent)),
        pace_usd: round(a.budget * elapsedShare(a, now)),
        period: { start: dayKey(start), expires: dayKey(end), from_config: a.explicitPeriod },
        calls,
        status: block ? "blocked" : a.budget - spent < MIN_REMAINING_USD ? "exhausted" : "ok",
        ...(block ? { blocked_until: new Date(block.until).toISOString(), detail: block.reason } : {}),
      };
    }),
  };
}

export function apiStartupLine(): string {
  if (!apiAccountsEnabled()) return "[API] API accounts: off (set API_ACCOUNTS to enable)";
  const list = getApiAccounts()
    .map((a) => `${a.name} $${spentInPeriod(a).toFixed(2)}/${a.budget} until ${dayKey(currentPeriod(a).end)}`)
    .join(", ");
  return `[API] API accounts: ${list} | routing ${routingLabel()}`;
}

// ─── Persistence ────────────────────────────────────────────────────

function scheduleSave(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveApiLedger();
  }, 5_000);
  saveTimer.unref();
}

export function saveApiLedger(): void {
  if (!ledger) return;
  const now = clock();
  const oldest = dayKey(now - KEEP_DAYS * DAY_MS);
  for (const days of Object.values(ledger.days)) {
    for (const d of Object.keys(days)) if (d < oldest) delete days[d];
  }
  for (const [k, b] of Object.entries(ledger.bindings)) if (now - b.lastUsed > DAY_MS) delete ledger.bindings[k];
  try {
    mkdirSync(accountsDir(), { recursive: true, mode: 0o700 });
    const tmp = `${ledgerFile()}.tmp`;
    writeFileSync(tmp, JSON.stringify(ledger), { mode: 0o600 });
    renameSync(tmp, ledgerFile());
  } catch (err) {
    console.error(`[API] Could not save the ledger: ${err instanceof Error ? err.message : err}`);
  }
}

/** Test helper: forget all state, re-read the environment, optional fake clock */
export function _resetApiAccountsForTests(now?: () => number): void {
  accounts = null;
  ledger = null;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  clock = now ?? Date.now;
  thinkingStore.clear();
}
