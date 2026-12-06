/**
 * OpenAI request -> Messages API request (no network).
 */

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { buildMessagesRequest, CACHE_TTL_BETA, THINKING_BINDING_BETA, RequestConversionError } from "./request.js";
import { resolveApiModel } from "./models.js";
import { ThinkingStore } from "./thinking-store.js";
import type { OpenAIChatRequest } from "../types/openai.js";
import type { ApiContentBlock } from "./types.js";

const PNG_1PX =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const TOOLS: OpenAIChatRequest["tools"] = [
  { type: "function", function: { name: "get_weather", description: "Wetter", parameters: { type: "object", properties: { city: { type: "string" } } } } },
  { type: "function", function: { name: "web.search", parameters: {} } },
];

const saved = { ...process.env };
afterEach(() => {
  for (const k of ["API_CACHE_TTL", "THINKING_DISPLAY", "API_MAX_TOKENS"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("model resolution", () => {
  it("honors exact IDs, maps aliases and old versions to 5.5, unknown to Opus 5.5", () => {
    assert.equal(resolveApiModel("claude-haiku-4-5").id, "claude-haiku-4-5");
    assert.equal(resolveApiModel("claude-haiku-4-5-20251001").id, "claude-haiku-4-5");
    assert.equal(resolveApiModel("claude-max/claude-sonnet-5-5").id, "claude-sonnet-5-5");
    assert.equal(resolveApiModel("claude-sonnet-4-6").id, "claude-sonnet-5-5");
    assert.equal(resolveApiModel("haiku").id, "claude-haiku-5-5");
    assert.equal(resolveApiModel("opus-max").id, "claude-opus-5-5");
    assert.equal(resolveApiModel("gpt-4o").id, "claude-opus-5-5");
  });
});

describe("buildMessagesRequest", () => {
  it("system prompt as cached block + automatic caching, 1h TTL by default", () => {
    const r = buildMessagesRequest({
      model: "claude-opus-5-5",
      messages: [
        { role: "system", content: "Antworte auf Deutsch." },
        { role: "user", content: "Hallo" },
      ],
    });
    assert.deepEqual(r.body.system, [{ type: "text", text: "Antworte auf Deutsch.", cache_control: { type: "ephemeral", ttl: "1h" } }]);
    assert.deepEqual(r.body.cache_control, { type: "ephemeral", ttl: "1h" });
    assert.ok(r.betas.includes(CACHE_TTL_BETA));
    assert.deepEqual(r.body.messages, [{ role: "user", content: [{ type: "text", text: "Hallo" }] }]);
    assert.equal(r.body.stream, true);
  });

  it("API_CACHE_TTL=5m, no system prompt -> no system field", () => {
    process.env.API_CACHE_TTL = "5m";
    const r = buildMessagesRequest({ model: "sonnet", messages: [{ role: "user", content: "x" }] });
    assert.equal(r.body.system, undefined);
    assert.deepEqual(r.body.cache_control, { type: "ephemeral", ttl: "5m" });
    assert.ok(!r.betas.includes(CACHE_TTL_BETA));
  });

  it("5.5 models: adaptive thinking with drop_block, effort only when the client sends one", () => {
    const a = buildMessagesRequest({ model: "claude-opus-5-5", messages: [{ role: "user", content: "x" }] });
    assert.deepEqual(a.body.thinking, {
      type: "adaptive",
      display: "summarized",
      block_binding: { prefix_mismatch_behavior: "drop_block" },
    });
    assert.ok(a.betas.includes(THINKING_BINDING_BETA));
    assert.equal(a.body.output_config, undefined);

    process.env.THINKING_DISPLAY = "omitted";
    const b = buildMessagesRequest({ model: "claude-opus-5-5", reasoning_effort: "xhigh", messages: [{ role: "user", content: "x" }] });
    assert.deepEqual(b.body.output_config, { effort: "xhigh" });
    assert.equal((b.body.thinking as { display?: string }).display, "omitted");
  });

  it("Haiku 4.5: budget thinking only with effort, max_tokens above the budget", () => {
    const a = buildMessagesRequest({ model: "claude-haiku-4-5", temperature: 1.5, messages: [{ role: "user", content: "x" }] });
    assert.equal(a.body.thinking, undefined);
    assert.equal(a.body.temperature, 1);
    const b = buildMessagesRequest({ model: "claude-haiku-4-5", effort: "high", max_tokens: 1000, temperature: 0.2, messages: [{ role: "user", content: "x" }] });
    assert.deepEqual(b.body.thinking, { type: "enabled", budget_tokens: 16384 });
    assert.ok(b.body.max_tokens > 16384);
    assert.equal(b.body.temperature, undefined);
  });

  it("max_tokens: API_MAX_TOKENS default, clamped to the model maximum", () => {
    assert.equal(buildMessagesRequest({ model: "opus", messages: [{ role: "user", content: "x" }] }).body.max_tokens, 32000);
    process.env.API_MAX_TOKENS = "64000";
    assert.equal(buildMessagesRequest({ model: "opus", messages: [{ role: "user", content: "x" }] }).body.max_tokens, 64000);
    assert.equal(
      buildMessagesRequest({ model: "claude-haiku-4-5", max_tokens: 500000, messages: [{ role: "user", content: "x" }] }).body.max_tokens,
      64000
    );
  });

  it("tools: schema, invalid names renamed (and mapped back), forced choice relaxed on Opus/Sonnet 5.5", () => {
    const r = buildMessagesRequest({
      model: "claude-sonnet-5-5",
      tools: TOOLS,
      tool_choice: { type: "function", function: { name: "get_weather" } },
      messages: [{ role: "user", content: "Wetter?" }],
    });
    assert.deepEqual(r.body.tools?.map((t) => t.name), ["get_weather", "web_search"]);
    assert.deepEqual(r.body.tools?.[1].input_schema, { type: "object", properties: {} });
    assert.equal(r.toolNames.get("web_search"), "web.search");
    assert.equal(r.toolNames.has("get_weather"), false);
    assert.deepEqual(r.body.tool_choice, { type: "auto" });
    assert.ok(r.notes.some((n) => n.includes("forced")));

    const none = buildMessagesRequest({ model: "opus", tools: TOOLS, tool_choice: "none", messages: [{ role: "user", content: "x" }] });
    assert.deepEqual(none.body.tool_choice, { type: "none" });
    const noTools = buildMessagesRequest({ model: "opus", tool_choice: "auto", messages: [{ role: "user", content: "x" }] });
    assert.equal(noTools.body.tools, undefined);
    assert.equal(noTools.body.tool_choice, undefined);
  });

  it("history: tool_use / tool_result, images, blank text dropped, roles merged", () => {
    const r = buildMessagesRequest({
      model: "opus",
      tools: TOOLS,
      messages: [
        { role: "user", content: [{ type: "text", text: "Was ist das?" }, { type: "image_url", image_url: { url: `data:image/jpeg;base64,${PNG_1PX}` } }] },
        { role: "user", content: "   " },
        { role: "assistant", content: "Ich schaue nach.", tool_calls: [{ id: "toolu_1", type: "function", function: { name: "web.search", arguments: '{"q":"x"}' } }] },
        { role: "tool", tool_call_id: "toolu_1", content: "Ergebnis" },
        { role: "user", content: "Danke" },
      ],
    });
    const [u1, a1, u2] = r.body.messages;
    assert.equal(r.body.messages.length, 3);
    assert.equal(u1.content.length, 2);
    // media type from the bytes, not from the data URL
    assert.deepEqual((u1.content[1] as { source: unknown }).source, { type: "base64", media_type: "image/png", data: PNG_1PX });
    assert.deepEqual(a1.content, [
      { type: "text", text: "Ich schaue nach." },
      { type: "tool_use", id: "toolu_1", name: "web_search", input: { q: "x" } },
    ]);
    assert.deepEqual(u2.content, [
      { type: "tool_result", tool_use_id: "toolu_1", content: "Ergebnis" },
      { type: "text", text: "Danke" },
    ]);
  });

  it("repairs: missing tool results filled, orphan results as text, trailing assistant dropped", () => {
    const r = buildMessagesRequest({
      model: "opus",
      messages: [
        { role: "tool", tool_call_id: "gone", content: "alt" },
        { role: "user", content: "Frage" },
        { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "f", arguments: "kaputt" } }, { id: "b", type: "function", function: { name: "f", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "a", content: "ok" },
        { role: "assistant", content: "Vorbelegung" },
      ],
    });
    const m = r.body.messages;
    assert.equal(m.length, 3);
    assert.equal(m[0].content[0].type, "text");
    assert.match((m[0].content[0] as { text: string }).text, /Tool result gone/);
    assert.deepEqual((m[1].content[0] as { input: unknown }).input, {});
    assert.deepEqual(m[2].content, [
      { type: "tool_result", tool_use_id: "a", content: "ok" },
      { type: "tool_result", tool_use_id: "b", content: "No result was returned for this tool call.", is_error: true },
    ]);
    assert.ok(r.notes.includes("trailing assistant turn dropped"));
  });

  it("empty request -> 400", () => {
    assert.throws(
      () => buildMessagesRequest({ model: "opus", messages: [{ role: "system", content: "nur System" }] }),
      (e: unknown) => e instanceof RequestConversionError && e.info.status === 400
    );
  });

  it("thinking blocks come back verbatim from the store (tool loop and text turn)", () => {
    const store = new ThinkingStore();
    const loop: ApiContentBlock[] = [
      { type: "thinking", thinking: "Ich brauche das Wetter.", signature: "sig-1" },
      { type: "text", text: "Moment." },
      { type: "tool_use", id: "toolu_9", name: "get_weather", input: { city: "Paris" } },
    ];
    const final: ApiContentBlock[] = [
      { type: "thinking", thinking: "17 Grad.", signature: "sig-2" },
      { type: "text", text: "In Paris sind es 17 °C." },
    ];
    store.remember(loop, "acc");
    store.remember(final, "acc");
    const req: OpenAIChatRequest = {
      model: "opus",
      tools: TOOLS,
      messages: [
        { role: "user", content: "Wetter Paris?" },
        { role: "assistant", content: "Moment.", tool_calls: [{ id: "toolu_9", type: "function", function: { name: "get_weather", arguments: '{"city": "Paris"}' } }] },
        { role: "tool", tool_call_id: "toolu_9", content: "17" },
        { role: "assistant", content: "In Paris sind es 17 °C. " },
        { role: "user", content: "Und morgen?" },
      ],
    };
    const r = buildMessagesRequest(req, { store, scope: "acc" });
    assert.deepEqual(r.body.messages[1].content, loop);
    assert.deepEqual(r.body.messages[3].content, final);
    // other account: no signatures from a foreign organization
    const other = buildMessagesRequest(req, { store, scope: "other" });
    assert.ok(!other.body.messages[1].content.some((b) => b.type === "thinking"));
  });

  it("Haiku 4.5 tool loop without stored thinking: thinking off for that turn", () => {
    const r = buildMessagesRequest({
      model: "claude-haiku-4-5",
      effort: "low",
      messages: [
        { role: "user", content: "x" },
        { role: "assistant", content: null, tool_calls: [{ id: "t", type: "function", function: { name: "f", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "t", content: "y" },
      ],
    });
    assert.equal(r.body.thinking, undefined);
  });
});
