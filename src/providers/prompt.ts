import type { ProviderRequest } from "./types.js";

/** Ask for JSON in words. The engine checks the answer against the schema afterwards. */
export function describeSchema(schema: Record<string, unknown>): string {
  return `Reply with one JSON object and nothing else. It must match this JSON Schema:\n${JSON.stringify(schema)}`;
}

const TEXT_ONLY = "This is a writing task. Do not use tools, read files or run commands. Reply with only the requested text.";

/** For tools without a separate system prompt or a schema option: both go into the prompt. */
export function composePrompt(request: ProviderRequest): string {
  const isAgent = request.agentFolder !== undefined;
  if (isAgent && request.system === undefined && request.schema === undefined) return request.prompt;
  return [
    ...(request.system === undefined ? [] : [`Instructions:\n${request.system}`]),
    ...(isAgent ? [] : [TEXT_ONLY]),
    ...(request.schema === undefined ? [] : [`${isAgent ? "When the work is done: " : ""}${describeSchema(request.schema)}`]),
    `Request:\n${request.prompt}`,
  ].join("\n\n");
}
