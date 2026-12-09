/**
 * Messages API errors -> OpenAI errors (same shape as server/errors.ts),
 * plus a kind the router acts on: "credit" means the API account cannot pay
 * (fall back to a subscription), "rate_limit" / "overloaded" are transient.
 *
 * Credit exhausted (docs 12/2026):
 *   402 billing_error
 *   429 rate_limit_error + error.details.error_code enforced_spend_limit_reached
 *       (tier spend cap, no retry-after, keeps failing)
 *   400 invalid_request_error when the org's own spend limit is reached
 *       (no code - recognized by its message)
 *
 * Workspace (docs 12/2026): a key scoped to the organization needs the
 * anthropic-workspace-id header - without it 400 "not scoped to a
 * workspace", an invalid ID 400, an unreachable workspace 404. That is an
 * account setting, not a problem of the request: kind "auth".
 */

import { errorBody, type CliErrorInfo } from "../server/errors.js";
import {
  INTERNAL_ERROR_MESSAGE,
  LIMIT_MESSAGE,
  MODEL_UNAVAILABLE_MESSAGE,
  OVERLOADED_MESSAGE,
  SERVICE_UNAVAILABLE_MESSAGE,
  rejectedMessage,
} from "../server/messages.js";

export type ApiErrorKind =
  | "credit"
  | "auth"
  | "rate_limit"
  | "overloaded"
  | "too_long"
  | "not_found"
  | "invalid_request"
  | "server";

export interface ApiErrorInfo extends CliErrorInfo {
  kind: ApiErrorKind;
  /** Seconds from retry-after, if the API sent one */
  retryAfterSec?: number;
}

export class ApiError extends Error {
  constructor(readonly info: ApiErrorInfo) {
    super(info.detail ?? info.body.error.message);
    this.name = "ApiError";
  }
}

const TOO_LONG_RE = /prompt is too long|input is too long|context (?:window|length)/i;
const SPEND_RE = /spend limit|credit balance|out of credits/i;
const WORKSPACE_RE = /anthropic-workspace-id|not scoped to a workspace|workspace `[^`]*` not found/i;

const TYPE_STATUS: Record<string, number> = {
  invalid_request_error: 400,
  authentication_error: 401,
  billing_error: 402,
  permission_error: 403,
  not_found_error: 404,
  request_too_large: 413,
  rate_limit_error: 429,
  api_error: 500,
  overloaded_error: 529,
};

/** HTTP status of an error type (error events inside a stream carry no status) */
export function statusForErrorType(type: string): number {
  return TYPE_STATUS[type] ?? 500;
}

function clientMessage(kind: ApiErrorKind, status: number): string {
  switch (kind) {
    case "credit":
    case "rate_limit":
      return LIMIT_MESSAGE;
    case "auth":
      return SERVICE_UNAVAILABLE_MESSAGE;
    case "overloaded":
      return OVERLOADED_MESSAGE;
    case "too_long":
      return "Prompt is too long";
    case "not_found":
      return MODEL_UNAVAILABLE_MESSAGE;
    case "invalid_request":
      return rejectedMessage(status);
    default:
      return INTERNAL_ERROR_MESSAGE;
  }
}

interface ApiErrorBody {
  error?: { type?: string; message?: string; details?: { error_code?: string } };
}

export function apiErrorInfo(status: number, raw: unknown, retryAfter?: string | null): ApiErrorInfo {
  const err = (raw as ApiErrorBody | null)?.error ?? {};
  const type = err.type || "";
  const apiMsg = (err.message || "").trim() || `HTTP ${status}`;
  // Full upstream message for the log (penalize, logCliError); the client
  // only gets a neutral text per kind - no key, workspace or org details
  const detail = `Anthropic API: ${apiMsg}`;
  const code = err.details?.error_code;
  const ra = Number(retryAfter);
  const retryAfterSec = Number.isFinite(ra) && ra > 0 ? ra : undefined;
  const make = (kind: ApiErrorKind, s: number, t: string, c: string | null): ApiErrorInfo => ({
    kind,
    status: s,
    body: errorBody(clientMessage(kind, s), t, c),
    detail,
    ...(retryAfterSec ? { retryAfterSec } : {}),
  });

  if (status === 402 || type === "billing_error" || code === "enforced_spend_limit_reached" ||
      (status === 400 && SPEND_RE.test(apiMsg))) {
    return make("credit", 429, "insufficient_quota", "insufficient_quota");
  }
  if ((status === 400 || status === 404) && WORKSPACE_RE.test(apiMsg)) {
    return make("auth", 401, "authentication_error", "invalid_api_key");
  }
  if (status === 401 || type === "authentication_error") return make("auth", 401, "authentication_error", "invalid_api_key");
  if (status === 403 || type === "permission_error") return make("auth", 403, "permission_error", "permission_denied");
  if (status === 429 || type === "rate_limit_error") return make("rate_limit", 429, "rate_limit_error", "rate_limit_exceeded");
  if (status === 529 || type === "overloaded_error") return make("overloaded", 503, "overloaded_error", "overloaded");
  if (status === 413 || type === "request_too_large") return make("too_long", 413, "invalid_request_error", "request_too_large");
  if (status === 400 && TOO_LONG_RE.test(apiMsg)) return make("too_long", 400, "invalid_request_error", "context_length_exceeded");
  if (status === 404 || type === "not_found_error") return make("not_found", 404, "invalid_request_error", "model_not_found");
  if (status >= 400 && status < 500) return make("invalid_request", status, "invalid_request_error", null);
  return make("server", 502, "api_error", null);
}
