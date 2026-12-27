import { z } from "zod";
import { RunnerError } from "../../errors.js";
import { classifyMessage } from "../classify.js";
import type { OutputReader } from "../process.js";
import { describeStep } from "../steps.js";
import type { ProviderOutput, StepListener } from "../types.js";

const PROVIDER = "codex";
const MINUTE = 60_000;

const itemSchema = z.object({
  id: z.string().optional(),
  type: z.string(),
  text: z.string().optional(),
  tool: z.string().optional(),
  command: z.string().optional(),
  query: z.string().optional(),
  changes: z.array(z.object({ path: z.string() })).optional(),
});

const eventSchema = z.object({
  type: z.string(),
  item: itemSchema.optional(),
  error: z.object({ message: z.string() }).optional(),
});

/** Everything Codex may do in a text-only job. Any other item, including ones added later, stops it. */
const HARMLESS_ITEMS = new Set(["agent_message", "reasoning", "error"]);
/** Its own to-do list. Not worth reporting as something the agent did. */
const PLAN_ITEM = "todo_list";

/** Reads the line-by-line output of `codex exec --json` for a single answer. */
export class CodexOutputReader implements OutputReader {
  private readonly onStep: StepListener | undefined;
  private readonly seen = new Set<string>();
  private answer: string | undefined;
  private failure: string | undefined;
  private completed = false;

  /** Pass `onStep` for a full agent job. Without it, any tool stops the run. */
  constructor(onStep?: StepListener) {
    this.onStep = onStep;
  }

  /** Returns an error when the run must be stopped immediately. */
  read(line: string): RunnerError | undefined {
    let data: unknown;
    try {
      data = JSON.parse(line);
    } catch {
      return undefined;
    }
    const event = eventSchema.safeParse(data).data;
    if (event === undefined) return undefined;
    if (event.item && !HARMLESS_ITEMS.has(event.item.type)) {
      if (this.onStep !== undefined) {
        this.report(event.item);
        return undefined;
      }
      return new RunnerError("tool_blocked", `The AI tried to use a tool (${event.item.tool ?? event.item.type}). Only text is allowed, so the job was stopped.`, {
        provider: PROVIDER,
      });
    }
    // Codex may send short progress messages first. The last message is the answer.
    if (event.type === "item.completed" && event.item?.type === "agent_message") this.answer = event.item.text;
    if (event.type === "turn.completed") this.completed = true;
    if (event.type === "turn.failed") this.failure = event.error?.message;
    return undefined;
  }

  /** Codex reports each action when it starts and again when it ends. Only the first counts. */
  private report(item: z.infer<typeof itemSchema>): void {
    if (item.type === PLAN_ITEM || (item.id !== undefined && this.seen.has(item.id))) return;
    if (item.id !== undefined) this.seen.add(item.id);
    const { command, query, changes } = item;
    this.onStep?.(describeStep(item.tool ?? item.type, { command, query, path: changes?.map((change) => change.path).join(", ") }));
  }

  finish(exitCode: number | null, stderr: string): ProviderOutput {
    if (exitCode !== 0 || !this.completed || this.failure !== undefined) {
      if (/unexpected argument|invalid value|unknown feature/i.test(stderr)) {
        throw new RunnerError("not_installed", "This Codex version is too old for hari-runner. Please update it.", { provider: PROVIDER });
      }
      const message = this.failure ?? (stderr.trim() || `Codex stopped with exit code ${String(exitCode)} and no answer.`);
      const error = classifyMessage(PROVIDER, message);
      const resetAt = error.code === "limit_reached" ? readResetTime(message, new Date()) : undefined;
      throw resetAt === undefined ? error : new RunnerError(error.code, message, { provider: PROVIDER, resetAt });
    }
    const text = this.answer?.trim() ?? "";
    if (text === "") throw new RunnerError("invalid_output", "Codex returned an empty answer.", { provider: PROVIDER });
    return { text, warnings: [] };
  }
}

/**
 * Codex gives the reset time only as text in this computer's time zone:
 * "try again at 9:16 AM", or "try again at Dec 29th, 2026 9:16 AM" on another day.
 */
export function readResetTime(message: string, now: Date): Date | undefined {
  const match = /try again at (?:(?<date>[A-Z][a-z]{2} \d{1,2})(?:st|nd|rd|th), (?<year>\d{4}) )?(?<time>\d{1,2}:\d{2} [AP]M)/.exec(message)?.groups;
  if (match === undefined) return undefined;
  const { date, year, time } = match;
  const day = date === undefined ? now.toDateString() : `${date} ${year ?? ""}`;
  const reset = new Date(`${day} ${time ?? ""}`);
  if (Number.isNaN(reset.getTime())) return undefined;
  // The text drops the seconds, so round up. A time just before midnight can belong to tomorrow.
  reset.setTime(reset.getTime() + MINUTE);
  if (date === undefined && reset < now) reset.setDate(reset.getDate() + 1);
  return reset;
}
