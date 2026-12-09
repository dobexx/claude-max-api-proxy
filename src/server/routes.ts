/**
 * API Route Handlers
 *
 * Implements OpenAI-compatible endpoints for Clawdbot integration
 */

import type { Request, Response } from "express";
import { v4 as uuidv4 } from "uuid";
import { existsSync, readdirSync } from "fs";
import { isAuthError, defaultClaudeConfigDir, runningSubprocessCount } from "../subprocess/manager.js";
import { RoutedSubprocess } from "../accounts/routed.js";
import { accountsEnabled, hasAnyCredentials, affinityKey } from "../accounts/pool.js";
import { openaiToCli, openaiToCliDelta } from "../adapter/openai-to-cli.js";
import { tryApiRoute } from "../api/route.js";
import {
  cliResultToOpenai,
  createDoneChunk,
  normalizeModelName,
  LastCallUsage,
} from "../adapter/cli-to-openai.js";
import { getSession, setSession, clearSession } from "../subprocess/session-store.js";
import type { OpenAIChatRequest, OpenAIToolCall } from "../types/openai.js";
import type { ClaudeCliAssistant, ClaudeCliResult, ClaudeCliStreamEvent } from "../types/claude-cli.js";
import { AUTH_ERROR, UPSTREAM_ERROR, cliErrorInfo, errorBody, logCliError, sendError, sseError } from "./errors.js";
import {
  getToolMode,
  continueToolRun,
  startToolRun,
  hasTrailingToolResults,
  toolRunStats,
} from "./tool-runs.js";

/**
 * Check whether Claude CLI credentials exist at all. On a fresh container
 * with an empty /data volume, every request would otherwise run into the
 * CLI's onboarding/login failure - we can answer that upfront instead.
 */
function hasClaudeCredentials(): boolean {
  if (accountsEnabled()) return hasAnyCredentials();
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) return true; // long-lived token (claude setup-token)
  const dir = defaultClaudeConfigDir();
  if (!dir) return false;
  try {
    if (!existsSync(dir)) return false;
    return readdirSync(dir).some((f) => f.endsWith(".json"));
  } catch {
    return false;
  }
}


/**
 * Parse a <tool_call>{...}</tool_call> envelope from Claude's text output.
 * Claude Code has no client-executed tool protocol in --print mode, so tool
 * requests arrive as text; we convert them into OpenAI tool_calls.
 */
function parseToolCall(text: string): { name: string; arguments: string } | null {
  const m = text.match(/<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]);
    if (typeof parsed.name !== "string") return null;
    return {
      name: parsed.name,
      arguments:
        typeof parsed.arguments === "string"
          ? parsed.arguments
          : JSON.stringify(parsed.arguments ?? {}),
    };
  } catch {
    return null;
  }
}

let toolCallSeq = 0;
function nextToolCallId(): string {
  return `call_${Date.now().toString(36)}${(toolCallSeq++).toString(36)}`;
}

interface SessionContext {
  sessionKey: string | undefined;
  resume: boolean;
  messageCount: number;
}

/**
 * Resolve CLI input for a request, resuming a persisted Claude CLI session
 * when we have one for this `request.user` key instead of replaying the
 * full message history on every turn.
 */
function resolveCliInput(
  body: OpenAIChatRequest,
  opts: { embedTools?: boolean } = {}
): {
  cliInput: ReturnType<typeof openaiToCli>;
  sessionKey: string | undefined;
  resume: boolean;
} {
  // Session resume requires a stable per-client identifier. Without `user`
  // we have no way to distinguish callers, so skip resume entirely rather
  // than fall back to a shared key that would cross-contaminate unrelated
  // conversations.
  const sessionKey = body.user;
  const existing = sessionKey ? getSession(sessionKey) : undefined;

  if (existing) {
    const cliInput = openaiToCliDelta(body, existing.messageCount, opts);
    cliInput.sessionId = existing.claudeSessionId;
    // Effort is per-request, not per-session: honor it on resumed turns too
    cliInput.effort = openaiToCli(body, opts).effort;
    return { cliInput, sessionKey, resume: true };
  }

  const cliInput = openaiToCli(body, opts);
  if (sessionKey) {
    cliInput.sessionId = uuidv4(); // pin a known ID so we can --resume it later
  }
  return { cliInput, sessionKey, resume: false };
}

/**
 * Handle POST /v1/chat/completions
 *
 * Main endpoint for chat requests, supports both streaming and non-streaming
 */
export async function handleChatCompletions(
  req: Request,
  res: Response
): Promise<void> {
  const requestId = uuidv4().replace(/-/g, "").slice(0, 24);
  const body = req.body as OpenAIChatRequest;
  const stream = body.stream === true;

  try {
    // Validate request
    if (!body.messages || !Array.isArray(body.messages) || body.messages.length === 0) {
      res.status(400).json({
        error: {
          message: "messages is required and must be a non-empty array",
          type: "invalid_request_error",
          code: "invalid_messages",
        },
      });
      return;
    }

    // API accounts (API_ACCOUNTS, default off): the request may be answered
    // through the Messages API; false = subscription (CLI) as usual
    if (await tryApiRoute(req, res, requestId, stream)) return;

    // Fresh container without any login: answer upfront instead of
    // letting the request run into the CLI's onboarding failure
    if (!hasClaudeCredentials()) {
      console.error("[Auth] No Claude credentials found - prompting admin to run the relogin flow");
      sendError(res, AUTH_ERROR, stream);
      return;
    }

    // Native client-tool support (TOOL_MODE=mcp, default): client tools are
    // exposed to the CLI as an MCP server. A request that carries results for
    // tool calls of a parked run continues that run in the same CLI process.
    if (getToolMode() === "mcp") {
      const continued = continueToolRun(body, res, requestId, stream);
      if (continued) {
        await continued;
        return;
      }
      if (body.tools && body.tools.length > 0) {
        // Results for a run that no longer exists (timed out, restarted):
        // never --resume a CLI session that may end in a dangling tool_use -
        // replay the full history in a fresh session instead.
        if (hasTrailingToolResults(body.messages) && body.user) {
          clearSession(body.user);
        }
        const tooled = resolveCliInput(body, { embedTools: false });
        await startToolRun({
          res,
          stream,
          requestId,
          cliInput: tooled.cliInput,
          tools: body.tools,
          sessionKey: tooled.sessionKey,
          resume: tooled.resume,
          messageCount: body.messages.length,
          chatKey: affinityKey(body.messages, body.user),
        });
        return;
      }
    }

    // Convert to CLI input format, resuming a persisted session when we have one
    const { cliInput, sessionKey, resume } = resolveCliInput(body);
    const subprocess = new RoutedSubprocess(affinityKey(body.messages, body.user));
    const sessionCtx: SessionContext = { sessionKey, resume, messageCount: body.messages.length };

    // Attached images (OpenAI image_url blocks) travel with cliInput.images
    // and are sent inline as image content blocks by the subprocess manager
    if (stream) {
      await handleStreamingResponse(req, res, subprocess, cliInput, requestId, sessionCtx);
    } else {
      await handleNonStreamingResponse(res, subprocess, cliInput, requestId, sessionCtx);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[handleChatCompletions] Error:", message);

    if (!res.headersSent) {
      res.status(500).json({
        error: {
          message,
          type: "server_error",
          code: null,
        },
      });
    }
  }
}

/**
 * Convert Claude tool_use ID to OpenAI-compatible call ID.
 * Claude uses "toolu_abc123", OpenAI uses "call_abc123".
 */
function toOpenAICallId(claudeId: string): string {
  return `call_${claudeId.replace("toolu_", "")}`;
}

/**
 * Handle streaming response (SSE)
 *
 * IMPORTANT: The Express req.on("close") event fires when the request body
 * is fully received, NOT when the client disconnects. For SSE connections,
 * we use res.on("close") to detect actual client disconnection.
 */
async function handleStreamingResponse(
  req: Request,
  res: Response,
  subprocess: RoutedSubprocess,
  cliInput: ReturnType<typeof openaiToCli>,
  requestId: string,
  sessionCtx: SessionContext
): Promise<void> {
  // Set SSE headers
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Request-Id", requestId);

  // CRITICAL: Flush headers immediately to establish SSE connection
  // Without this, headers are buffered and client times out waiting
  res.flushHeaders();

  // Send initial comment to confirm connection is alive
  res.write(":ok\n\n");

  return new Promise<void>((resolve, reject) => {
    let isFirst = true;
    let lastModel = "claude-sonnet-4";
    const lastCall = new LastCallUsage();
    let isComplete = false;
    let hasEmittedText = false;
    let toolCallIndex = 0;
    let inToolBlock = false;
    let accumulatedText = "";
    // When the client provides tools, Claude asks for them via a <tool_call>
    // text envelope - buffer text so we can convert it into real tool_calls
    const expectsClientTools = !!cliInput.hasClientTools;

    // Handle actual client disconnect (response stream closed)
    res.on("close", () => {
      if (!isComplete) {
        // Client disconnected before response completed - kill subprocess
        subprocess.kill();
      }
      resolve();
    });

    // When a new text content block starts after we've already emitted text,
    // insert a separator so text from different blocks doesn't run together
    subprocess.on("text_block_start", () => {
      if (hasEmittedText && !res.writableEnded) {
        const sepChunk = {
          id: `chatcmpl-${requestId}`,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: lastModel,
          choices: [{
            index: 0,
            delta: {
              content: "\n\n",
            },
            finish_reason: null,
          }],
        };
        res.write(`data: ${JSON.stringify(sepChunk)}\n\n`);
      }
    });

    // Extended thinking: forward as OpenAI-style reasoning chunks
    // (OpenWebUI renders delta.reasoning as a collapsible "thinking" section).
    // Note: on subscription auth thinking text is omitted unless the CLI runs
    // with --thinking-display summarized (see THINKING_DISPLAY) - empty
    // deltas are skipped here.
    subprocess.on("thinking_delta", (event: ClaudeCliStreamEvent) => {
      const delta = event.event.delta;
      const text = (delta?.type === "thinking_delta" && delta.thinking) || "";
      if (text && !res.writableEnded) {
        const chunk = {
          id: `chatcmpl-${requestId}`,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: lastModel,
          choices: [{
            index: 0,
            delta: { reasoning: text },
            finish_reason: null,
          }],
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
    });

    // Handle streaming content deltas
    subprocess.on("content_delta", (event: ClaudeCliStreamEvent) => {
      const delta = event.event.delta;
      let text = (delta?.type === "text_delta" && delta.text) || "";
      if (expectsClientTools) {
        // Buffer instead of streaming: the text may be a <tool_call> envelope
        // that must be converted into tool_calls, never shown to the user
        accumulatedText += text;
        return;
      }
      // CLI surfaces auth failures as plain text on stdout in some failure
      // modes - swallow them here; the error/close handlers emit the guidance
      // message exactly once.
      if (text && subprocess.hasAuthError()) {
        return;
      }
      if (text && !res.writableEnded) {
        const chunk = {
          id: `chatcmpl-${requestId}`,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: lastModel,
          choices: [{
            index: 0,
            delta: {
              role: isFirst ? "assistant" : undefined,
              content: text,
            },
            finish_reason: null,
          }],
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        isFirst = false;
        hasEmittedText = true;
      }
    });

    // DISABLED: Tool call forwarding causes an agentic loop — OpenClaw interprets
    // Claude Code's internal tool_use (Read, Bash, etc.) as calls it needs to
    // handle, triggering repeated requests. Claude Code handles tools internally
    // via --print mode; only the final text result should be forwarded.
    // TODO: Re-enable with a non-tool_calls display mechanism (e.g. inline text).
    //
    // subprocess.on("tool_use_start", (event: ClaudeCliStreamEvent) => {
    //   if (res.writableEnded) return;
    //   const block = event.event.content_block;
    //   if (block?.type !== "tool_use") return;
    //
    //   inToolBlock = true;
    //   const chunk = {
    //     id: `chatcmpl-${requestId}`,
    //     object: "chat.completion.chunk",
    //     created: Math.floor(Date.now() / 1000),
    //     model: lastModel,
    //     choices: [{
    //       index: 0,
    //       delta: {
    //         role: isFirst ? "assistant" : undefined,
    //         tool_calls: [{
    //           index: toolCallIndex,
    //           id: toOpenAICallId(block.id),
    //           type: "function" as const,
    //           function: {
    //             name: block.name,
    //             arguments: "",
    //           },
    //         }],
    //       },
    //       finish_reason: null,
    //     }],
    //   };
    //   res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    //   isFirst = false;
    // });
    //
    // subprocess.on("input_json_delta", (event: ClaudeCliStreamEvent) => {
    //   if (res.writableEnded) return;
    //   const delta = event.event.delta;
    //   if (delta?.type !== "input_json_delta") return;
    //
    //   const chunk = {
    //     id: `chatcmpl-${requestId}`,
    //     object: "chat.completion.chunk",
    //     created: Math.floor(Date.now() / 1000),
    //     model: lastModel,
    //     choices: [{
    //       index: 0,
    //       delta: {
    //         tool_calls: [{
    //           index: toolCallIndex,
    //           function: {
    //             arguments: delta.partial_json,
    //           },
    //         }],
    //       },
    //       finish_reason: null,
    //     }],
    //   };
    //   res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    // });
    //
    // subprocess.on("content_block_stop", () => {
    //   if (inToolBlock) {
    //     toolCallIndex++;
    //     inToolBlock = false;
    //   }
    // });

    // Handle final assistant message (for model name)
    subprocess.on("assistant", (message: ClaudeCliAssistant) => {
      lastModel = normalizeModelName(message.message.model);
    });

    // The model is known from the very first event (system init) - use it
    // right away so early chunks don't carry a placeholder model name
    subprocess.on("message", (msg: { type?: string; subtype?: string; model?: string; event?: { type?: string; message?: { model?: string } } }) => {
      lastCall.observe(msg);
      const model =
        msg.type === "system" && msg.subtype === "init"
          ? msg.model
          : msg.type === "stream_event" && msg.event?.type === "message_start"
            ? msg.event.message?.model
            : undefined;
      if (model) lastModel = normalizeModelName(model);
    });

    subprocess.on("result", (result: ClaudeCliResult) => {
      isComplete = true;
      // Same stdout-based auth failure as in non-streaming mode: a real
      // error (shown in red) with actionable relogin guidance.
      if (!res.writableEnded && isAuthError(result.result || "", null)) {
        console.error("[Auth] Claude CLI authentication expired - user notified in chat");
        res.write(sseError(AUTH_ERROR));
        res.end();
        resolve();
        return;
      }
      // CLI failed before the model said anything ("Prompt is too long",
      // limit, unknown model ...): answer with an error event instead of
      // passing the error text off as the assistant's reply
      const cliError = cliErrorInfo(result);
      if (cliError && !hasEmittedText && !accumulatedText && !res.writableEnded) {
        if (sessionCtx.sessionKey) clearSession(sessionCtx.sessionKey);
        logCliError("Streaming", cliError);
        res.write(sseError(cliError));
        res.end();
        resolve();
        return;
      }
      if (sessionCtx.sessionKey && cliInput.sessionId) {
        setSession(sessionCtx.sessionKey, cliInput.sessionId, sessionCtx.messageCount);
      }
      // Client-tool request? The streamed text is a <tool_call> envelope -
      // replace it with proper OpenAI tool_calls chunks
      if (expectsClientTools) {
        const tc = parseToolCall(accumulatedText || result.result || "");
        if (tc && !res.writableEnded) {
          const callId = nextToolCallId();
          const chunk = {
            id: `chatcmpl-${requestId}`,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model: lastModel,
            choices: [{
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [{
                  index: 0,
                  id: callId,
                  type: "function",
                  function: { name: tc.name, arguments: tc.arguments },
                }],
              },
              finish_reason: "tool_calls",
            }],
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          resolve();
          return;
        }
      }
      // No tool call detected - flush the buffered text as regular content
      if (expectsClientTools && accumulatedText && !res.writableEnded) {
        const textChunk = {
          id: `chatcmpl-${requestId}`,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: lastModel,
          choices: [{
            index: 0,
            delta: { role: "assistant", content: accumulatedText },
            finish_reason: null,
          }],
        };
        res.write(`data: ${JSON.stringify(textChunk)}\n\n`);
        hasEmittedText = true;
        isFirst = false;
      }
      if (!res.writableEnded) {
        // Send final done chunk with finish_reason and usage data
        const doneChunk = createDoneChunk(requestId, lastModel);
        const usage = lastCall.usage(result.usage);
        if (usage) doneChunk.usage = usage;
        res.write(`data: ${JSON.stringify(doneChunk)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      }
      resolve();
    });

    subprocess.on("error", (error: Error) => {
      console.error("[Streaming] Error:", error.message);
      // Resume may have failed (e.g. stale/missing session) — drop it so the
      // next turn self-heals with a fresh full-history session
      if (sessionCtx.resume && sessionCtx.sessionKey) {
        clearSession(sessionCtx.sessionKey);
      }
      if (subprocess.hasUpstreamBlock()) {
        logCliError("Streaming", UPSTREAM_ERROR);
        sendError(res, UPSTREAM_ERROR, true);
        resolve();
        return;
      }
      if (subprocess.hasAuthError()) {
        console.error("[Auth] Claude CLI authentication expired - user notified in chat");
        sendError(res, AUTH_ERROR, true);
        resolve();
        return;
      }
      sendError(res, { status: 500, body: errorBody(error.message, "server_error", null) }, true);
      resolve();
    });

    subprocess.on("close", (code: number | null) => {
      // Subprocess exited - ensure response is closed
      if (code !== 0 && !isComplete) {
        if (sessionCtx.resume && sessionCtx.sessionKey) {
          clearSession(sessionCtx.sessionKey);
        }
        if (!res.writableEnded) {
          // Abnormal exit without result - send error
          const info = subprocess.hasUpstreamBlock()
            ? UPSTREAM_ERROR
            : subprocess.hasAuthError()
              ? AUTH_ERROR
              : { status: 500, body: errorBody(`Claude CLI exited with code ${code} without a response`, "server_error", null) };
          res.write(`data: ${JSON.stringify(info.body)}\n\n`);
        }
      }
      if (!res.writableEnded) {
        res.write("data: [DONE]\n\n");
        res.end();
      }
      resolve();
    });

    // Start the subprocess
    subprocess.start(cliInput.prompt, {
      model: cliInput.model,
      sessionId: cliInput.sessionId,
      resume: sessionCtx.resume,
      effort: cliInput.effort,
      disableBuiltinTools: cliInput.hasClientTools,
      images: cliInput.images,
      systemPrompt: cliInput.systemPrompt,
      systemPromptMode: cliInput.systemPromptMode,
    }).catch((err) => {
      console.error("[Streaming] Subprocess start error:", err);
      const message = err instanceof Error ? err.message : String(err);
      const status = err instanceof Error && err.name === "NoAccountAvailableError" ? 503 : 500;
      sendError(res, { status, body: errorBody(message, "server_error", null) }, true);
      resolve();
    });
  });
}

/**
 * Handle non-streaming response
 */
async function handleNonStreamingResponse(
  res: Response,
  subprocess: RoutedSubprocess,
  cliInput: ReturnType<typeof openaiToCli>,
  requestId: string,
  sessionCtx: SessionContext
): Promise<void> {
  return new Promise((resolve) => {
    let finalResult: ClaudeCliResult | null = null;
    const lastCall = new LastCallUsage();
    subprocess.on("message", (msg: unknown) => lastCall.observe(msg));
    // DISABLED: see tool call forwarding comment in handleStreamingResponse
    // const accumulatedToolCalls: OpenAIToolCall[] = [];
    //
    // subprocess.on("assistant", (message: ClaudeCliAssistant) => {
    //   for (const block of message.message.content) {
    //     if (block.type === "tool_use") {
    //       accumulatedToolCalls.push({
    //         id: toOpenAICallId(block.id),
    //         type: "function",
    //         function: {
    //           name: block.name,
    //           arguments: JSON.stringify(block.input),
    //         },
    //       });
    //     }
    //   }
    // });

    subprocess.on("result", (result: ClaudeCliResult) => {
      finalResult = result;
    });

    subprocess.on("error", (error: Error) => {
      console.error("[NonStreaming] Error:", error.message);
      if (sessionCtx.resume && sessionCtx.sessionKey) {
        clearSession(sessionCtx.sessionKey);
      }
      if (subprocess.hasUpstreamBlock()) {
        logCliError("NonStreaming", UPSTREAM_ERROR);
        sendError(res, UPSTREAM_ERROR, false);
        resolve();
        return;
      }
      if (subprocess.hasAuthError()) {
        console.error("[Auth] Claude CLI authentication expired - user notified in chat");
        sendError(res, AUTH_ERROR, false);
        resolve();
        return;
      }
      sendError(res, { status: 500, body: errorBody(error.message, "server_error", null) }, false);
      resolve();
    });

    subprocess.on("close", (code: number | null) => {
      if (finalResult) {
        // The CLI reports expired OAuth as a synthetic assistant/result TEXT on
        // stdout (no stderr signature) - catch it here and return guidance
        // instead of forwarding the raw error string as chat content.
        if (subprocess.hasAuthError() || isAuthError(finalResult.result || "", null)) {
          console.error("[Auth] Claude CLI authentication expired - user notified in chat");
          sendError(res, AUTH_ERROR, false);
          resolve();
          return;
        }
        // CLI failed before the model said anything: real HTTP error instead
        // of a 200 whose "answer" is the error text (OpenWebUI's compaction
        // would otherwise store that text as the chat summary)
        const cliError = cliErrorInfo(finalResult);
        if (cliError) {
          if (sessionCtx.sessionKey) clearSession(sessionCtx.sessionKey);
          logCliError("NonStreaming", cliError);
          sendError(res, cliError, false);
          resolve();
          return;
        }
        if (sessionCtx.sessionKey && cliInput.sessionId) {
          setSession(sessionCtx.sessionKey, cliInput.sessionId, sessionCtx.messageCount);
        }
        // Client-tool request? Convert <tool_call> text into OpenAI tool_calls
        if (cliInput.hasClientTools) {
          const tc = parseToolCall(finalResult.result || "");
          if (tc) {
            res.json({
              id: `chatcmpl-${requestId}`,
              object: "chat.completion",
              created: Math.floor(Date.now() / 1000),
              model: "claude-sonnet-4",
              choices: [{
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [{
                    id: nextToolCallId(),
                    type: "function",
                    function: { name: tc.name, arguments: tc.arguments },
                  }],
                },
                finish_reason: "tool_calls",
              }],
              usage: lastCall.usage(finalResult.usage),
            });
            resolve();
            return;
          }
        }
        res.json(cliResultToOpenai(finalResult, requestId, undefined, lastCall.usage(finalResult.usage)));
      } else {
        if (sessionCtx.resume && sessionCtx.sessionKey) {
          clearSession(sessionCtx.sessionKey);
        }
        if (!res.headersSent) {
          if (subprocess.hasUpstreamBlock()) {
            logCliError("NonStreaming", UPSTREAM_ERROR);
            sendError(res, UPSTREAM_ERROR, false);
          } else if (subprocess.hasAuthError()) {
            console.error("[Auth] Claude CLI authentication expired - user notified in chat");
            sendError(res, AUTH_ERROR, false);
          } else {
            res.status(500).json({
              error: {
                message: `Claude CLI exited with code ${code} without response`,
                type: "server_error",
                code: null,
              },
            });
          }
        }
      }
      resolve();
    });

    // Start the subprocess
    subprocess
      .start(cliInput.prompt, {
        model: cliInput.model,
        sessionId: cliInput.sessionId,
        resume: sessionCtx.resume,
        effort: cliInput.effort,
        disableBuiltinTools: cliInput.hasClientTools,
        images: cliInput.images,
        systemPrompt: cliInput.systemPrompt,
        systemPromptMode: cliInput.systemPromptMode,
      })
      .catch((error) => {
        const status = error instanceof Error && error.name === "NoAccountAvailableError" ? 503 : 500;
        sendError(res, { status, body: errorBody(error.message, "server_error", null) }, false);
        resolve();
      });
  });
}

/**
 * Handle GET /v1/models
 *
 * Returns available models
 */
export function handleModels(_req: Request, res: Response): void {
  const now = Math.floor(Date.now() / 1000);
  const modelIds = [
    "claude-opus-4",
    "claude-opus-4-6",
    "claude-sonnet-4",
    "claude-sonnet-4-5",
    "claude-sonnet-4-6",
    "claude-sonnet-5",
    "claude-sonnet-5-5",
    "claude-opus-5",
    "claude-opus-5-5",
    "claude-haiku-4",
    "claude-haiku-4-5",
    "claude-haiku-5-5",
  ];
  res.json({
    object: "list",
    data: modelIds.map((id) => ({
      id,
      object: "model",
      owned_by: "anthropic",
      created: now,
    })),
  });
}

/**
 * Handle GET /health
 *
 * Health check endpoint
 */
/**
 * GET /stats - process memory, uptime and running Claude CLI processes.
 * Protected by the API key (unlike /health). Long tool loops count as
 * running while the CLI waits for the client's tool results.
 */
export function handleStats(_req: Request, res: Response): void {
  const mem = process.memoryUsage();
  const toMB = (bytes: number) => Math.round((bytes / 1024 / 1024) * 10) / 10;
  res.json({
    timestamp: new Date().toISOString(),
    uptime_seconds: Math.floor(process.uptime()),
    memory_mb: {
      rss: toMB(mem.rss),
      heap_used: toMB(mem.heapUsed),
      heap_total: toMB(mem.heapTotal),
      external: toMB(mem.external),
    },
    active_subprocesses: runningSubprocessCount(),
    tool_runs: toolRunStats(),
  });
}

export function handleHealth(_req: Request, res: Response): void {
  res.json({
    status: "ok",
    provider: "claude-code-cli",
    timestamp: new Date().toISOString(),
  });
}
