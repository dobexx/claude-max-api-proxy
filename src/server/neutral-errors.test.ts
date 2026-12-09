/**
 * Error answers reach chat clients: they must not reveal accounts, orgs,
 * login state, admin paths or raw CLI / upstream messages. The original
 * text is kept in `detail` for the server log.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cliErrorInfo, internalError, AUTH_ERROR } from "./errors.js";
import { apiErrorInfo, ApiError } from "../api/errors.js";

const LEAK_RE = /loupz|jungherz|org[a-z_]*[-_ ]?id|@|workspace|anthropic api|cli:|relogin|\/admin/i;

describe("neutral error texts for clients", () => {
  it("CLI errors: neutral body, original text only in detail", () => {
    const cases = [
      { result: "Failed to authenticate. API Error: 403 Attention Required! | Cloudflare", api_error_status: 403 },
      { result: "You've hit your limit for jungherz · resets 11am", api_error_status: 429 },
      { result: "Overloaded (org abc-123)", api_error_status: 529 },
      { result: "There's an issue with the selected model for org loupz" },
      { result: "Bad request in workspace wrk_1 of loupz", api_error_status: 400 },
      { result: "Internal error for user x@y.de", api_error_status: 500 },
      { result: "Something odd happened in /data/accounts/jungherz" },
    ];
    for (const c of cases) {
      const info = cliErrorInfo({ is_error: true, ...c })!;
      assert.doesNotMatch(info.body.error.message, LEAK_RE, c.result);
      assert.equal(info.detail, c.result);
    }
  });

  it("keeps 'Prompt is too long' (clients match it for compaction)", () => {
    const info = cliErrorInfo({ is_error: true, result: "Prompt is too long: 1012345 tokens > 1000000 maximum" })!;
    assert.equal(info.status, 400);
    assert.equal(info.body.error.message, "Prompt is too long");
    assert.equal(info.body.error.code, "context_length_exceeded");
  });

  it("Messages API errors: no 'Anthropic API: ...' for the client, full text in detail", () => {
    const raw = (message: string, type = "invalid_request_error") => ({ type: "error", error: { type, message } });
    const infos = [
      apiErrorInfo(400, raw("This organization key is not scoped to a workspace")),
      apiErrorInfo(401, raw("invalid x-api-key", "authentication_error")),
      apiErrorInfo(400, raw("Your credit balance is too low to access the Anthropic API.")),
      apiErrorInfo(400, raw("tools.0.custom.input_schema: invalid")),
      apiErrorInfo(500, raw("boom", "api_error")),
    ];
    for (const info of infos) {
      assert.doesNotMatch(info.body.error.message, LEAK_RE);
      assert.match(info.detail ?? "", /^Anthropic API: /);
    }
    // the router still sees the details (workspace check, logs)
    assert.match(new ApiError(infos[0]).message, /workspace/);
    assert.equal(infos[0].kind, "auth");
  });

  it("login and internal errors are neutral", () => {
    assert.doesNotMatch(AUTH_ERROR.body.error.message, LEAK_RE);
    assert.doesNotMatch(AUTH_ERROR.body.error.message, /login|anmeld/i);
    const e = internalError("No Claude account available (loupz 90 %, jungherz 96 %)", 503);
    assert.equal(e.status, 503);
    assert.doesNotMatch(e.body.error.message, LEAK_RE);
    assert.match(e.detail ?? "", /jungherz/);
  });
});
