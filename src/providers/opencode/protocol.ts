import { z } from "zod";
import { RunnerError } from "../../errors.js";
import { classifyMessage } from "../classify.js";
import type { OutputReader } from "../process.js";
import { describeStep } from "../steps.js";
import type { ProviderOutput, StepListener } from "../types.js";

const PROVIDER = "opencode";

const partSchema = z.object({
  messageID: z.string().optional(),
  text: z.string().optional(),
  tool: z.string().optional(),
  reason: z.string().optional(),
  state: z.object({ input: z.unknown().optional() }).optional(),
});

const eventSchema = z.object({
  type: z.string(),
  sessionID: z.string().optional(),
  part: partSchema.optional(),
  error: z
    .object({
      name: z.string(),
      data: z
        .object({
          message: z.string().optional(),
          statusCode: z.number().optional(),
          responseHeaders: z.record(z.string(), z.string()).optional(),
        })
        .optional(),
    })
    .optional(),
});

/** Reads the line-by-line output of `opencode run --format json` for a single answer. */
export class OpenCodeOutputReader implements OutputReader {
  /** OpenCode saves every run. The provider deletes the session of a text job afterwards. */
  sessionId: string | undefined;
  private readonly onStep: StepListener | undefined;
  private messageId: string | undefined;
  private text = "";
  private endReason: string | undefined;
  private failure: z.infer<typeof eventSchema>["error"];

  /** Pass `onStep` for a full agent job. Without it, any tool stops the run. */
  constructor(onStep?: StepListener) {
    this.onStep = onStep;
  }

  read(line: string): RunnerError | undefined {
    const event = parseEvent(line);
    if (event === undefined) return undefined;
    this.sessionId ??= event.sessionID;
    if (event.error) this.failure = event.error;
    const { part } = event;
    if (part === undefined) return undefined;
    if (event.type === "tool_use") {
      const tool = part.tool ?? "tool";
      if (this.onStep === undefined) {
        return new RunnerError("tool_blocked", `The AI tried to use a tool (${tool}). Only text is allowed, so the job was stopped.`, { provider: PROVIDER });
      }
      this.onStep(describeStep(tool, part.state?.input));
    }
    if (event.type === "text") {
      // An agent sends a short message with each step. The last message is the answer.
      if (part.messageID !== this.messageId) this.text = "";
      this.messageId = part.messageID;
      this.text += part.text ?? "";
    }
    if (event.type === "step_finish") this.endReason = part.reason;
    return undefined;
  }

  /**
   * On a rate limit OpenCode retries silently for as long as the service asks, which can be hours.
   * Its log is the only sign, so stop there and let the runner do the waiting.
   */
  readError(line: string): RunnerError | undefined {
    if (!line.includes('message="stream error"')) return undefined;
    const detail = /error\.error="((?:[^"\\]|\\.)*)"/.exec(line)?.[1];
    if (detail === undefined) return undefined;
    const problem = classifyMessage(PROVIDER, detail.replace(/^\w+: /, ""));
    return problem.code === "limit_reached" ? problem : undefined;
  }

  finish(exitCode: number | null, stderr: string): ProviderOutput {
    if (this.failure !== undefined || exitCode !== 0) throw this.explain(exitCode, stderr);
    if (this.endReason === "length") {
      throw new RunnerError("invalid_output", "The answer was cut off because it was too long.", { provider: PROVIDER });
    }
    if (this.endReason === "content-filter") throw new RunnerError("refused", "The AI declined this request.", { provider: PROVIDER });
    const text = this.text.trim();
    if (text === "") throw new RunnerError("invalid_output", "OpenCode returned an empty answer.", { provider: PROVIDER });
    return { text, warnings: [] };
  }

  private explain(exitCode: number | null, stderr: string): RunnerError {
    // For some problems the answer only says "check the logs", and the log has the reason.
    const missingModel = /ProviderModelNotFoundError: ([^"\\\n]*)/.exec(stderr)?.[1];
    if (missingModel !== undefined) return new RunnerError("model_unavailable", missingModel, { provider: PROVIDER });
    if (/unknown (?:argument|option)|unrecognized flag/i.test(stderr)) {
      return new RunnerError("not_installed", "This OpenCode version does not fit hari-runner. It needs OpenCode 1, version 1.19 or newer.", { provider: PROVIDER });
    }
    if (this.failure === undefined) {
      // Tools are reported only once they finish, so a crash may have cut one off.
      this.onStep?.("OpenCode stopped unexpectedly, perhaps in the middle of a step");
    }
    const data = this.failure?.data;
    const message = data?.message ?? this.failure?.name ?? (stderr.trim().split("\n").at(-1) || `OpenCode exited with code ${String(exitCode)} and no answer.`);
    const make = (code: RunnerError["code"]): RunnerError => new RunnerError(code, message, { provider: PROVIDER });
    if (this.failure?.name === "ProviderAuthError") return make("login_required");
    switch (data?.statusCode) {
      case 401: case 403: return make("login_required");
      case 402: case 429: return make("limit_reached");
      case 404: return make("model_unavailable");
      case 400: case 413: case 422: return make("invalid_request");
      default: return classifyMessage(PROVIDER, message);
    }
  }
}

function parseEvent(line: string): z.infer<typeof eventSchema> | undefined {
  try {
    return eventSchema.safeParse(JSON.parse(line)).data;
  } catch {
    return undefined;
  }
}
