import { z } from "zod";
import {
  generateResultSchema,
  jobSchema,
  modelListSchema,
  providerStatusSchema,
  scheduleSchema,
  type GenerateRequest,
  type GenerateResult,
  type Job,
  type JobRequest,
  type JobStatus,
  type ModelList,
  type ProviderStatus,
  type Schedule,
  type ScheduleRequest,
} from "./schemas.js";

export type { GenerateRequest, GenerateResult, Job, JobRequest, JobStatus, ProviderStatus, Schedule, ScheduleRequest };

const POLL_MS = 1_000;

const errorBodySchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    provider: z.string().optional(),
    resetAt: z.string().optional(),
    steps: z.array(z.string()).optional(),
  }),
});

const okSchema = z.object({ ok: z.literal(true) });

/** Thrown for every failed call. `code` is one of the codes in docs/API.md, or `unreachable`. */
export class HariRunnerError extends Error {
  readonly code: string;
  readonly status: number;
  readonly provider: string | undefined;
  readonly resetAt: string | undefined;
  /** What an agent had already done, when `code` is `agent_stopped`. */
  readonly steps: string[] | undefined;

  constructor(
    message: string,
    details: {
      code: string;
      status: number;
      provider?: string | undefined;
      resetAt?: string | undefined;
      steps?: string[] | undefined;
      cause?: unknown;
    },
  ) {
    super(message, { cause: details.cause });
    this.name = "HariRunnerError";
    this.code = details.code;
    this.status = details.status;
    this.provider = details.provider;
    this.resetAt = details.resetAt;
    this.steps = details.steps;
  }
}

export type ClientOptions = {
  /** From `hari-runner token`. Keep it on a server or in a desktop app, never in public web code. */
  token: string;
  /** Defaults to `http://127.0.0.1:4777`. */
  url?: string;
};

export type HariRunnerClient = {
  generate: (request: GenerateRequest, signal?: AbortSignal) => Promise<GenerateResult & { jobId: string }>;
  createJob: (request: JobRequest) => Promise<Job>;
  getJob: (id: string) => Promise<Job>;
  /** Check a job every second until it has succeeded, failed, been missed or been cancelled. */
  waitForJob: (id: string, signal?: AbortSignal) => Promise<Job>;
  listJobs: (filter?: { status?: JobStatus; limit?: number }) => Promise<Job[]>;
  cancelJob: (id: string) => Promise<Job>;
  retryJob: (id: string) => Promise<Job>;
  createSchedule: (request: ScheduleRequest) => Promise<Schedule>;
  listSchedules: () => Promise<Schedule[]>;
  setScheduleEnabled: (id: string, enabled: boolean) => Promise<Schedule>;
  deleteSchedule: (id: string) => Promise<void>;
  providers: () => Promise<ProviderStatus[]>;
  /** The models of one provider, and the effort levels of each. */
  listModels: (provider: string) => Promise<ModelList>;
  resumeProvider: (id: string) => Promise<void>;
};

/** Small typed client for apps. Uses only `fetch`, so it works in Node, Electron, Bun and Deno. */
export function createClient({ token, url = "http://127.0.0.1:4777" }: ClientOptions): HariRunnerClient {
  async function call<T>(schema: z.ZodType<T>, method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    let response: Response;
    try {
      response = await fetch(new URL(path, url), {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new HariRunnerError(`hari-runner is not running at ${url}. Start it with \`hari-runner start\`.`, {
        code: "unreachable",
        status: 0,
        cause: error,
      });
    }
    const data: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const parsed = errorBodySchema.safeParse(data);
      const details = parsed.success ? parsed.data.error : { code: "unexpected_response", message: `hari-runner answered with status ${response.status}.` };
      throw new HariRunnerError(details.message, { status: response.status, ...details });
    }
    return schema.parse(data);
  }

  const byId = (group: string, id: string, action = ""): string => `/v1/${group}/${encodeURIComponent(id)}${action}`;

  const getJob = (id: string): Promise<Job> => call(jobSchema, "GET", byId("jobs", id));

  return {
    generate: (request, signal) => call(generateResultSchema.extend({ jobId: z.string() }), "POST", "/v1/generate", request, signal),
    createJob: (request) => call(jobSchema, "POST", "/v1/jobs", request),
    getJob,
    waitForJob: async (id, signal) => {
      for (;;) {
        const job = await getJob(id);
        if (job.status !== "queued" && job.status !== "running") return job;
        signal?.throwIfAborted();
        await new Promise((resolve) => { setTimeout(resolve, POLL_MS); });
      }
    },
    listJobs: async (filter = {}) => {
      const query = new URLSearchParams();
      if (filter.status !== undefined) query.set("status", filter.status);
      if (filter.limit !== undefined) query.set("limit", String(filter.limit));
      return (await call(z.object({ jobs: z.array(jobSchema) }), "GET", `/v1/jobs?${query.toString()}`)).jobs;
    },
    cancelJob: (id) => call(jobSchema, "POST", byId("jobs", id, "/cancel")),
    retryJob: (id) => call(jobSchema, "POST", byId("jobs", id, "/retry")),
    createSchedule: (request) => call(scheduleSchema, "POST", "/v1/schedules", request),
    listSchedules: async () => (await call(z.object({ schedules: z.array(scheduleSchema) }), "GET", "/v1/schedules")).schedules,
    setScheduleEnabled: (id, enabled) => call(scheduleSchema, "PATCH", byId("schedules", id), { enabled }),
    deleteSchedule: async (id) => { await call(okSchema, "DELETE", byId("schedules", id)); },
    providers: async () => (await call(z.object({ providers: z.array(providerStatusSchema) }), "GET", "/v1/providers")).providers,
    listModels: (id) => call(modelListSchema, "GET", byId("providers", id, "/models")),
    resumeProvider: async (id) => { await call(okSchema, "POST", byId("providers", id, "/resume")); },
  };
}
