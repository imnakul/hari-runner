import { z } from "zod";
import { RunnerError } from "../../errors.js";
import { classifyMessage } from "../classify.js";
import type { OutputReader } from "../process.js";
import { describeStep } from "../steps.js";
import type { ProviderOutput, StepListener } from "../types.js";

const PROVIDER = "command-code";

const lineSchema = z.union([
  z.object({
    type: z.literal("event"),
    event: z.object({
      type: z.string(),
      toolCallId: z.string().optional(),
      toolName: z.string().optional(),
      input: z.unknown().optional(),
      description: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal("result"),
    subtype: z.string(),
    stopReason: z.string().optional(),
    finalText: z.string().default(""),
    error: z.union([z.string(), z.object({ message: z.string() }).transform((error) => error.message)]).optional(),
  }),
]);

type Result = Extract<z.infer<typeof lineSchema>, { type: "result" }>;

/** Exit codes from Command Code's documentation of headless mode. */
const CODE_BY_EXIT = new Map<number, RunnerError["code"]>([
  [3, "login_required"],
  [4, "tool_blocked"],
  [5, "limit_reached"],
  [6, "provider_error"],
  [7, "provider_error"],
  [8, "invalid_output"],
  [9, "invalid_output"],
  [10, "limit_reached"],
]);

/** Reads the line-by-line output of `cmdc -p --output-format json` for a single answer. */
export class CommandCodeOutputReader implements OutputReader {
  private readonly onStep: StepListener | undefined;
  private readonly seen = new Set<string>();
  private result: Result | undefined;

  /** Pass `onStep` for a full agent job. Without it, any tool stops the run. */
  constructor(onStep?: StepListener) {
    this.onStep = onStep;
  }

  read(line: string): RunnerError | undefined {
    const parsed = parseLine(line);
    if (parsed === undefined) return undefined;
    if (parsed.type === "result") {
      this.result = parsed;
      return undefined;
    }
    const { type, toolCallId, toolName, input, description } = parsed.event;
    // Any event about a tool counts, including kinds that newer versions may add.
    if (!type.startsWith("tool_")) return undefined;
    const tool = toolName ?? "tool";
    if (this.onStep === undefined) {
      return new RunnerError("tool_blocked", `The AI tried to use a tool (${tool}). Only text is allowed, so the job was stopped.`, { provider: PROVIDER });
    }
    // Each call is reported when queued, running and done. Only the first counts.
    if (toolCallId !== undefined && this.seen.has(toolCallId)) return undefined;
    if (toolCallId !== undefined) this.seen.add(toolCallId);
    if (toolCallId !== undefined || type === "tool_running") this.onStep(describeStep(tool, input ?? { description }));
    return undefined;
  }

  finish(exitCode: number | null, stderr: string): ProviderOutput {
    const result = this.result;
    if (exitCode !== 0 || result?.subtype !== "success") {
      if (/unknown option/i.test(stderr)) {
        throw new RunnerError("not_installed", "This Command Code version is too old. Run `cmdc update`.", { provider: PROVIDER });
      }
      const message = (result?.error ?? stderr).replace(/^Error: /, "").trim() || `Command Code exited with code ${String(exitCode)} and no answer.`;
      const known = exitCode === null ? undefined : CODE_BY_EXIT.get(exitCode);
      if (known === "login_required") {
        // Its own message says `cmd login`, which on Windows would open the system's shell.
        throw new RunnerError(known, "Not signed in to Command Code. Run `hari-runner login command-code`.", { provider: PROVIDER });
      }
      throw known === undefined ? classifyMessage(PROVIDER, message) : new RunnerError(known, message, { provider: PROVIDER });
    }
    if (result.stopReason === "max_tokens") {
      throw new RunnerError("invalid_output", "The answer was cut off because it was too long.", { provider: PROVIDER });
    }
    if (result.stopReason === "refusal") throw new RunnerError("refused", "The AI declined this request.", { provider: PROVIDER });
    const text = result.finalText.trim();
    if (text === "") throw new RunnerError("invalid_output", "Command Code returned an empty answer.", { provider: PROVIDER });
    return { text, warnings: [] };
  }
}

function parseLine(line: string): z.infer<typeof lineSchema> | undefined {
  try {
    return lineSchema.safeParse(JSON.parse(line)).data;
  } catch {
    return undefined;
  }
}
