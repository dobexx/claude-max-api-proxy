/**
 * Chat request via an API account (Messages API) instead of the CLI.
 *
 * tryApiRoute decides per request (accounts.ts: binding, pace, credit) and
 * answers it completely - streaming or not, client tools included (tool_calls
 * go straight back to the client, no MCP bridge needed). It returns false
 * when the request belongs to a subscription: by decision, or because every
 * API account failed before the first byte went out (credit gone, rate limit,
 * overload, bad key), or because the API rejected the request itself (400 /
 * 404) - the CLI path then takes over as if nothing happened.
 */

import type { Request, Response } from "express";
import { affinityKey } from "../accounts/pool.js";
import { errorBody, logCliError, sendError } from "../server/errors.js";
import type { OpenAIChatRequest } from "../types/openai.js";
import {
  apiAccountsEnabled,
  bindRoute,
  blockForCredit,
  decideRoute,
  pauseAccount,
  recordCost,
  spentInPeriod,
  subscriptionUsable,
  thinkingStore,
  workspaceEnvName,
  type ApiAccount,
} from "./accounts.js";
import { runMessages } from "./client.js";
import { ApiError, type ApiErrorInfo } from "./errors.js";
import { callCost } from "./pricing.js";
import { buildMessagesRequest, RequestConversionError } from "./request.js";
import { CompletionBuilder, SseChunkWriter } from "./stream.js";

/** Error kinds after which another account or a subscription may try (nothing sent yet) */
const FALLBACK_KINDS = new Set<ApiErrorInfo["kind"]>(["credit", "rate_limit", "overloaded", "auth", "server"]);

/**
 * Error kinds where the API rejects this request itself (e.g. a client tool
 * schema or content block it does not accept) - another API account would
 * fail the same way, the CLI may still answer it. The account stays usable.
 */
const SUBSCRIPTION_KINDS = new Set<ApiErrorInfo["kind"]>(["invalid_request", "not_found"]);

function penalize(a: ApiAccount, info: ApiErrorInfo): void {
  const msg = info.body.error.message.slice(0, 160);
  switch (info.kind) {
    case "credit":
      blockForCredit(a, msg);
      break;
    case "rate_limit":
      pauseAccount(a, (info.retryAfterSec ?? 60) * 1000, "rate limit");
      break;
    case "overloaded":
      pauseAccount(a, 30_000, "overloaded");
      break;
    case "auth":
      pauseAccount(a, 60 * 60_000, `key rejected: ${msg}`);
      if (/workspace/i.test(msg)) {
        console.error(
          `[API] ${a.name}: check ${workspaceEnvName(a.name)} (workspace ID wrkspc_..., Console > Settings > Workspaces) ` +
            `or use a key scoped to one workspace`
        );
      }
      break;
    case "server":
      pauseAccount(a, 15_000, `API error: ${msg}`);
      break;
    default:
      break;
  }
}

export async function tryApiRoute(
  req: Request,
  res: Response,
  requestId: string,
  stream: boolean
): Promise<boolean> {
  if (!apiAccountsEnabled()) return false;
  const body = req.body as OpenAIChatRequest;
  const key = affinityKey(body.messages, body.user);
  const tried = new Set<string>();

  for (;;) {
    const decision = decideRoute(key, tried);
    const account = decision.account;
    if (!account) {
      if (tried.size > 0) console.error(`[API] ${[...tried].join(", ")} failed - answering via subscription`);
      bindRoute(key, null);
      return false;
    }

    let built;
    try {
      built = buildMessagesRequest(body, { store: thinkingStore, scope: account.name });
    } catch (err) {
      if (err instanceof RequestConversionError) {
        sendError(res, err.info, stream);
        return true;
      }
      throw err;
    }

    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abort.abort();
    };
    res.on("close", onClose);

    let started = false;
    const builder = stream ? null : new CompletionBuilder(requestId, built.model.id);
    const emitter =
      builder ??
      new SseChunkWriter(
        (s) => {
          if (!started) {
            started = true;
            res.setHeader("Content-Type", "text/event-stream");
            res.setHeader("Cache-Control", "no-cache");
            res.setHeader("Connection", "keep-alive");
            res.setHeader("X-Request-Id", requestId);
            res.flushHeaders();
          }
          if (!res.writableEnded) res.write(s);
        },
        requestId,
        built.model.id
      );

    const t0 = Date.now();
    try {
      const t = await runMessages(
        { apiKey: account.key, workspaceId: account.workspace, body: built.body, betas: built.betas, signal: abort.signal },
        emitter,
        built.toolNames
      );
      const cost = callCost(built.model.id, t.usage, built.cacheTtl);
      if (cost) recordCost(account, cost);
      thinkingStore.remember(t.content(), account.name);
      bindRoute(key, account);
      if (builder) {
        if (!res.headersSent) res.json(builder.response());
      } else if (!res.writableEnded) {
        res.end();
      }
      const u = t.usage;
      console.log(
        `[API] ${account.name} ${built.model.id} (${decision.reason}) ${Date.now() - t0} ms: ` +
          `in ${u.input_tokens ?? 0}, cache read ${u.cache_read_input_tokens ?? 0}, cache write ${u.cache_creation_input_tokens ?? 0}, ` +
          `out ${u.output_tokens ?? 0} = $${(cost?.usd ?? 0).toFixed(4)} | period $${spentInPeriod(account).toFixed(2)}/${account.budget}` +
          (built.notes.length ? ` | ${[...new Set(built.notes)].join("; ")}` : "")
      );
      return true;
    } catch (err) {
      if (abort.signal.aborted) {
        console.log(`[API] ${account.name}: client disconnected after ${Date.now() - t0} ms`);
        return true;
      }
      if (err instanceof ApiError) {
        penalize(account, err.info);
        if (!started && FALLBACK_KINDS.has(err.info.kind)) {
          console.error(`[API] ${account.name}: ${err.info.kind} (${err.info.body.error.message.slice(0, 120)}) - trying the next route`);
          tried.add(account.name);
          continue;
        }
        if (!started && SUBSCRIPTION_KINDS.has(err.info.kind) && subscriptionUsable()) {
          console.error(`[API] ${account.name}: ${err.info.kind} (${err.info.body.error.message.slice(0, 200)}) - answering via subscription`);
          bindRoute(key, null);
          return false;
        }
        logCliError("API", err.info);
        sendError(res, err.info, stream);
        return true;
      }
      const message = err instanceof Error ? err.message : String(err);
      const info = { status: 500, body: errorBody(`API request failed: ${message}`, "server_error", null) };
      logCliError("API", info);
      sendError(res, info, stream);
      return true;
    } finally {
      res.off("close", onClose);
    }
  }
}
