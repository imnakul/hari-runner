import { z } from "zod";
import { errorDetailsSchema } from "./errors.js";

/** Windows caps a command line near 8,000 characters, and Claude Code takes the schema as an argument. */
const MAX_SCHEMA_CHARS = 6_000;

export const providerIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);

/** Letters, digits and `. : / [ ] @ + ~ - _`. Anything else could be misread on a Windows command line. */
export const modelNameSchema = z.string().regex(/^[A-Za-z0-9~@][\w.:/[\]@+~-]{0,149}$/, "model contains unsupported characters");

/** How hard a model thinks, such as `low` or `high`. Every provider has its own levels. */
export const effortSchema = z.string().regex(/^[a-z][a-z-]{0,19}$/, "effort must be one word, such as low, medium or high");

const outputSchemaSchema = z
  .record(z.string(), z.unknown())
  .refine((schema) => schema["type"] === "object", 'schema must have "type": "object" at the top level')
  .refine(
    (schema) => JSON.stringify(schema).length <= MAX_SCHEMA_CHARS,
    `schema must be under ${MAX_SCHEMA_CHARS} characters`,
  );

/** A file to go with the prompt. Its type is recognised from its content. */
const attachmentInputSchema = z.strictObject({
  /** Shown to the AI, so that the prompt can refer to it. */
  name: z.string().trim().min(1).max(200).regex(/^[^\p{Cc}"]+$/u, "contains unsupported characters"),
  /** The content as base64. A data URL works too. */
  data: z.string().min(1),
});

export type AttachmentInput = z.infer<typeof attachmentInputSchema>;

const attachmentInfoSchema = z.object({
  name: z.string(),
  type: z.string(),
  /** In bytes. */
  size: z.number(),
  /** SHA-256 of the content. */
  hash: z.string(),
});

export type AttachmentInfo = z.infer<typeof attachmentInfoSchema>;

/** One piece of text (or structured data) to generate. */
export const generateRequestSchema = z.strictObject({
  prompt: z.string().trim().min(1).max(200_000),
  /** Standing instructions, such as tone or language. */
  system: z.string().trim().min(1).max(50_000).optional(),
  /** Which provider to use. Defaults to `defaultProvider` in the config. */
  provider: providerIdSchema.optional(),
  /** Providers the runner may switch to. It never switches unless you list one here or in the config. */
  fallback: z.array(providerIdSchema).max(5).optional(),
  /** Model for the main provider. Fallback providers use their own default. */
  model: modelNameSchema.optional(),
  /** How hard the model thinks. Only for the main provider, and only if it has levels. */
  effort: effortSchema.optional(),
  /** JSON Schema. When set, the answer is parsed, checked against it and returned as `json`. */
  schema: outputSchemaSchema.optional(),
  /**
   * Turns on full agent mode: the AI works in this folder and may change files, run commands and
   * use the web. The folder must be allowed first with `hari-runner allow`.
   */
  agentFolder: z.string().min(1).max(1_000).optional(),
  timeoutSeconds: z.number().int().min(10).max(7_200).optional(),
  /** Images and documents, together up to 20 MB. */
  attachments: z.array(attachmentInputSchema).max(20).optional(),
});

export type GenerateRequest = z.infer<typeof generateRequestSchema>;

/** A request as it is saved and shown: with facts about the attachments in place of their content. */
export const savedRequestSchema = generateRequestSchema.extend({ attachments: z.array(attachmentInfoSchema).optional() });

export type SavedRequest = z.infer<typeof savedRequestSchema>;

const usefulForMinutesSchema = z.number().int().min(1).max(43_200);

export const jobRequestSchema = generateRequestSchema.extend({
  /** ISO date-time with an offset. Leave out to run now. */
  runAt: z.iso.datetime({ offset: true }).optional(),
  /** How long after `runAt` the answer is still worth having. Later than that, the job is marked missed. */
  usefulForMinutes: usefulForMinutesSchema.optional(),
  /** Sending the same key twice returns the first job instead of creating a second one. */
  idempotencyKey: z.string().min(1).max(200).optional(),
});

export type JobRequest = z.infer<typeof jobRequestSchema>;

export const scheduleRequestSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  /** Five-part cron expression, such as `0 9 * * 1-5`. */
  cron: z.string().trim().min(9).max(100),
  /** IANA time zone, such as `Asia/Kolkata`. Defaults to this computer's. */
  timezone: z.string().min(1).max(60).optional(),
  usefulForMinutes: usefulForMinutesSchema.optional(),
  request: generateRequestSchema,
});

export type ScheduleRequest = z.infer<typeof scheduleRequestSchema>;

export const generateResultSchema = z.object({
  text: z.string(),
  json: z.record(z.string(), z.unknown()).optional(),
  provider: z.string(),
  model: z.string().optional(),
  warnings: z.array(z.string()),
  /** What the agent did, in order. Only for jobs with an `agentFolder`. */
  steps: z.array(z.string()).optional(),
});

export type GenerateResult = z.infer<typeof generateResultSchema>;

export const JOB_STATUSES = ["queued", "running", "succeeded", "failed", "missed", "cancelled"] as const;
export const jobStatusSchema = z.enum(JOB_STATUSES);
export type JobStatus = z.infer<typeof jobStatusSchema>;

export const jobSchema = z.object({
  id: z.string(),
  status: jobStatusSchema,
  /** Why a queued job is on hold: a plan limit, or a provider that needs you to sign in. */
  waitingFor: z.enum(["limit", "login"]).nullable(),
  request: savedRequestSchema,
  scheduleId: z.string().nullable(),
  runAt: z.string(),
  usefulUntil: z.string(),
  nextAttemptAt: z.string(),
  attempts: z.number(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  result: generateResultSchema.nullable(),
  /** The final error, or the latest one while the job is still being retried. */
  error: errorDetailsSchema.nullable(),
});

export type Job = z.infer<typeof jobSchema>;

export const scheduleSchema = z.object({
  id: z.string(),
  name: z.string(),
  cron: z.string(),
  timezone: z.string(),
  enabled: z.boolean(),
  usefulForMinutes: z.number(),
  request: savedRequestSchema,
  nextRunAt: z.string().nullable(),
  lastRunAt: z.string().nullable(),
  /** Runs that never became a job, because the computer was off or the previous run was unfinished. */
  skippedRuns: z.number(),
  createdAt: z.string(),
});

export type Schedule = z.infer<typeof scheduleSchema>;

export const providerStatusSchema = z.object({
  id: z.string(),
  label: z.string(),
  /** Who pays: your plan, an API key, whatever the tool itself is set up with, or nobody (`none`, a local model). */
  auth: z.enum(["plan", "api-key", "own", "none"]),
  /** Whether it can work as a full agent. */
  agent: z.boolean(),
  /** Whether images can be attached. Documents always can. */
  images: z.boolean(),
  installed: z.boolean(),
  version: z.string().optional(),
  login: z.enum(["signed-in", "signed-out", "unknown"]),
  /** What to do next when something is missing. */
  help: z.string().optional(),
  warnings: z.array(z.string()),
  /** Set while the runner is holding this provider's jobs. */
  onHold: z.object({ reason: z.enum(["limit", "login"]), until: z.string() }).nullable(),
});

export type ProviderStatus = z.infer<typeof providerStatusSchema>;

const modelOptionSchema = z.object({
  /** What to send as `model`. */
  id: z.string(),
  label: z.string(),
  /** Its levels for `effort`, lowest first. Empty when it has none, or its provider does not say. */
  efforts: z.array(z.string()),
  /** Costs nothing to use, as its provider says. Left out when it doesn't say. */
  free: z.literal(true).optional(),
  /** Used when neither the request nor the settings name one. Left out when the provider doesn't say. */
  usual: z.literal(true).optional(),
});

export type ModelOption = z.infer<typeof modelOptionSchema>;

/** What a provider offers. The list is empty when it cannot be read, but naming a model still works. */
export const modelListSchema = z.object({
  models: z.array(modelOptionSchema),
  /** What it uses when a request names none. `null` means that the provider decides. */
  model: z.string().nullable(),
  effort: z.string().nullable(),
});

export type ModelList = z.infer<typeof modelListSchema>;

/** First validation problem as one readable line. */
export function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
    .join("; ");
}
