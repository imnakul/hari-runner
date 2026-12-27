import { z } from "zod";

const MAX_STEP_CHARS = 200;

/** The input field that best says what a tool call does, most telling first. */
const TELLING_FIELDS = ["command", "file_path", "filePath", "path", "pattern", "url", "query", "description"] as const;

const inputSchema = z.record(z.string(), z.unknown());

/** One readable line for a tool call, such as `Bash: npm test`. */
export function describeStep(tool: string, input?: unknown): string {
  const fields = inputSchema.safeParse(input).data ?? {};
  const detail = TELLING_FIELDS.map((name) => fields[name]).find((value) => typeof value === "string" && value.trim() !== "");
  const line = (typeof detail === "string" ? `${tool}: ${detail}` : tool).replace(/\s+/g, " ").trim();
  return line.length > MAX_STEP_CHARS ? `${line.slice(0, MAX_STEP_CHARS - 1)}…` : line;
}
