/**
 * How OpenAI `system` messages reach the Claude CLI.
 *
 * SYSTEM_PROMPT_MODE:
 *   append  (default) - client system prompt is appended to Claude Code's
 *                       default system prompt (--append-system-prompt-file).
 *                       Real system-level weight, Claude Code behavior kept.
 *   replace           - client system prompt replaces Claude Code's default
 *                       system prompt entirely (--system-prompt-file).
 *                       Built-in tools stay available, their usage guidance
 *                       from the default prompt is gone.
 *   wrap              - legacy: system messages are inlined into the user
 *                       prompt as <system>...</system> blocks.
 *
 * OPENCLAW_TOOL_MAPPING (on|off, default on): the OpenClaw tool-name mapping
 * that is appended to the system prompt when the client sends no tools. Only
 * useful for OpenClaw clients - set to off for OpenWebUI and other clients.
 */

export type SystemPromptMode = "wrap" | "append" | "replace";

const MODES: SystemPromptMode[] = ["wrap", "append", "replace"];
let warnedInvalidMode = false;

export function getSystemPromptMode(): SystemPromptMode {
  const raw = (process.env.SYSTEM_PROMPT_MODE ?? "").trim().toLowerCase();
  if (!raw) return "append";
  if ((MODES as string[]).includes(raw)) return raw as SystemPromptMode;
  if (!warnedInvalidMode) {
    warnedInvalidMode = true;
    console.error(
      `[Prompt] Unknown SYSTEM_PROMPT_MODE "${process.env.SYSTEM_PROMPT_MODE}" - using "append" (valid: ${MODES.join(", ")})`
    );
  }
  return "append";
}

const OFF_VALUES = ["off", "0", "false", "no", "none"];

export function isOpenClawMappingEnabled(): boolean {
  const raw = (process.env.OPENCLAW_TOOL_MAPPING ?? "on").trim().toLowerCase();
  return !OFF_VALUES.includes(raw);
}

/**
 * CLI_LEAN (on|off, default on): run the Claude CLI like a plain model call.
 *   - no built-in tools (Bash, Read, Edit, WebSearch, ...) - client tools keep
 *     working through the MCP bridge
 *   - no Claude Code system prompt: the client's system prompt replaces it
 *     (whatever SYSTEM_PROMPT_MODE says, except wrap); without one the model
 *     gets none, like a direct API call
 *   - no settings files (hooks, permissions, env overrides)
 * Saves ~22k prompt tokens on requests without client tools (OpenWebUI task
 * requests such as titles and tags) and keeps the model out of the container.
 * CLI_LEAN=off restores the agent behavior (e.g. OpenClaw with Bash/Read).
 */
export function isLeanCli(): boolean {
  const raw = (process.env.CLI_LEAN ?? "on").trim().toLowerCase();
  return !OFF_VALUES.includes(raw);
}
