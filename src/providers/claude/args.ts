import type { ProviderRequest } from "../types.js";

/** Set by some users for other tools. Each would bill something other than the Claude plan. */
export const CLAUDE_BILLING_VARIABLES = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

/** The only `CLAUDE*` variables passed on: where the user's login is, and what Windows and company networks need. */
const KEPT_VARIABLES = new Set([
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_GIT_BASH_PATH",
  "CLAUDE_CODE_CERT_STORE",
  "CLAUDE_CODE_CLIENT_CERT",
  "CLAUDE_CODE_CLIENT_KEY",
]);

/**
 * Environment for Claude Code. An allowlist, because a runner started from inside a Claude Code
 * session inherits dozens of variables that change how the new process signs in and behaves.
 * In plan mode every `ANTHROPIC_*` variable goes too, as those redirect requests or billing.
 *
 * `accountFolder` is where an extra account keeps its sign-in. A login token in the environment would win over it.
 */
export function claudeEnvironment(auth: "plan" | "api-key", accountFolder?: string): NodeJS.ProcessEnv {
  const kept = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => {
      const key = name.toUpperCase();
      if (accountFolder !== undefined && (key === "CLAUDE_CONFIG_DIR" || key === "CLAUDE_CODE_OAUTH_TOKEN")) return false;
      if (key.startsWith("CLAUDE")) return KEPT_VARIABLES.has(key);
      return auth === "api-key" || !key.startsWith("ANTHROPIC_");
    }),
  );
  return accountFolder === undefined ? kept : { ...kept, CLAUDE_CONFIG_DIR: accountFolder };
}

const output = ["--print", "--output-format", "stream-json", "--verbose", "--no-session-persistence"] as const;

/** Files only fit into the JSON form of the input. */
export function claudeInput(prompt: string, files: ProviderRequest["files"]): string {
  if (files === undefined) return prompt;
  const content = [
    ...files.map((file) => ({
      type: file.type.startsWith("image/") ? "image" : "document",
      source: { type: "base64", media_type: file.type, data: file.data.toString("base64") },
    })),
    { type: "text", text: prompt },
  ];
  return `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`;
}

/** Asks Claude Code to say hello, which includes its models. No AI is called, so it costs nothing. */
export const CLAUDE_HELLO = {
  args: ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", ""],
  stdin: `${JSON.stringify({ type: "control_request", request_id: "models", request: { subtype: "initialize" } })}\n`,
};

function requestArgs(request: ProviderRequest): string[] {
  return [
    ...(request.files === undefined ? [] : ["--input-format", "stream-json"]),
    ...(request.model === undefined ? [] : ["--model", request.model]),
    ...(request.effort === undefined ? [] : ["--effort", request.effort]),
    ...(request.schema === undefined ? [] : ["--json-schema", JSON.stringify(request.schema)]),
  ];
}

/**
 * Arguments for full agent mode. Nobody is there to answer permission questions, so all are allowed.
 * The user's own settings, CLAUDE.md, MCP servers and hooks apply, as in their terminal.
 */
export function buildClaudeAgentArgs(request: ProviderRequest, systemPromptFile: string | undefined): string[] {
  return [
    ...output,
    "--permission-mode", "bypassPermissions",
    ...(systemPromptFile === undefined ? [] : ["--append-system-prompt-file", systemPromptFile]),
    ...requestArgs(request),
  ];
}

/**
 * Arguments for one text-only answer: no tools, no MCP servers, no saved session,
 * and none of the user's hooks, settings or CLAUDE.md.
 * Based on MonoCode's `buildClaudeSpawnArgs` (see NOTICE).
 */
export function buildClaudeArgs(request: ProviderRequest, systemPromptFile: string, inPieces = false): string[] {
  return [
    ...output,
    ...(inPieces ? ["--include-partial-messages"] : []),
    "--tools", "",
    "--strict-mcp-config",
    "--mcp-config", JSON.stringify({ mcpServers: {} }),
    "--setting-sources", "",
    "--settings", JSON.stringify({ disableAllHooks: true }),
    "--disable-slash-commands",
    "--system-prompt-file", systemPromptFile,
    ...requestArgs(request),
  ];
}
