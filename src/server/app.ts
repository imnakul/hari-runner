import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { RunnerError, toRunnerError, type ErrorDetails } from "../errors.js";
import type { JobEngine } from "../jobs/engine.js";
import type { Logger } from "../logger.js";
import { describeIssues, generateRequestSchema, jobRequestSchema, jobStatusSchema, scheduleRequestSchema } from "../schemas.js";
import { VERSION } from "../version.js";
import { retryAfter, STATUS_BY_CODE, type ErrorStatus } from "./errors.js";
import { createOpenAiRoutes } from "./openai.js";
import type { Startup } from "../startup.js";
import { toOrigin } from "./origins.js";

const MEGABYTE = 1024 * 1024;
/** Room for 20 MB of attachments, which base64 makes a third larger, and the text. */
const MAX_BODY_BYTES = 30 * MEGABYTE;
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

const listQuerySchema = z.object({
  status: jobStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** What an allowed app may do with hari-runner itself. */
export type RunnerControl = {
  stop: () => void;
  startup: Startup;
};

const STOP_DELAY_MS = 100;

export type AppOptions = {
  engine: JobEngine;
  token: string;
  allowedOrigins: readonly string[];
  logger: Logger;
  control?: RunnerControl | undefined;
};

/** Hashing first makes both sides the same length, which a constant-time comparison needs. */
function sameSecret(left: string, right: string): boolean {
  const digest = (value: string): Buffer => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(left), digest(right));
}

function hostName(header: string | undefined): string {
  return (header ?? "").toLowerCase().replace(/:\d+$/, "");
}

async function readBody<T>(context: Context, schema: z.ZodType<T>): Promise<T> {
  let data: unknown;
  try {
    data = await context.req.json();
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    throw new RunnerError("invalid_request", "The request body is not valid JSON.", { cause: error });
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new RunnerError("invalid_request", describeIssues(parsed.error));
  return parsed.data;
}

function errorResponse(context: Context, status: ErrorStatus, error: ErrorDetails | { code: string; message: string }): Response {
  return context.json({ error }, status);
}

function notFound(context: Context, what: string): Response {
  return errorResponse(context, 404, { code: "not_found", message: `No ${what} with this id.` });
}

/** An app that has hari-runner built in decides itself when it runs. */
function notHere(context: Context): Response {
  return errorResponse(context, 404, { code: "not_found", message: "This hari-runner is part of another app, which starts and stops it." });
}

/** The local HTTP API. See docs/API.md. */
export function createApp({ engine, token, allowedOrigins, logger, control }: AppOptions): Hono {
  const origins = new Set(allowedOrigins.flatMap((address) => toOrigin(address) ?? []));
  const app = new Hono();

  app.onError((error, context) => {
    if (error instanceof HTTPException) {
      const tooLarge = error.status === 413;
      return errorResponse(context, tooLarge ? 413 : 400, {
        code: "invalid_request",
        message: tooLarge ? `The request is larger than ${MAX_BODY_BYTES / MEGABYTE} MB.` : error.message,
      });
    }
    if (!(error instanceof RunnerError)) {
      logger.warn("request failed", { path: context.req.path, reason: toRunnerError(error).message });
      return errorResponse(context, 500, { code: "internal_error", message: "Something went wrong in hari-runner. Check its log." });
    }
    if (error.resetAt) context.header("Retry-After", retryAfter(error.resetAt));
    return errorResponse(context, STATUS_BY_CODE[error.code], error.toDetails());
  });
  app.notFound((context) => errorResponse(context, 404, { code: "not_found", message: "Unknown address. See docs/API.md." }));

  // A website can point its own domain at 127.0.0.1 (DNS rebinding). Its Host header gives it away.
  app.use(async (context, next) => {
    if (!LOCAL_HOSTS.has(hostName(context.req.header("host")))) {
      return errorResponse(context, 403, { code: "forbidden", message: "Use http://127.0.0.1 to reach hari-runner." });
    }
    const origin = context.req.header("origin");
    if (origin !== undefined && !origins.has(origin)) {
      return errorResponse(context, 403, { code: "forbidden", message: `Add ${origin} to allowedOrigins in the config, then restart hari-runner, to use it from there.` });
    }
    await next();
    return undefined;
  });
  // Any header is fine from an allowed page. OpenAI's library, for one, sends several of its own.
  app.use(cors({ origin: [...origins], allowMethods: ["GET", "POST", "PATCH", "DELETE"] }));

  app.get("/v1/health", (context) => context.json({ ok: true, name: "hari-runner", version: VERSION }));

  app.use(async (context, next) => {
    const given = /^Bearer (.+)$/.exec(context.req.header("authorization") ?? "")?.[1];
    if (given === undefined || !sameSecret(given, token)) {
      return errorResponse(context, 401, { code: "unauthorized", message: "Missing or wrong token. Run `hari-runner token` to see it." });
    }
    await next();
    return undefined;
  });
  app.use(bodyLimit({ maxSize: MAX_BODY_BYTES }));
  app.route("/v1", createOpenAiRoutes(engine, logger));

  app.get("/v1/providers", async (context) => context.json({ providers: await engine.checkProviders() }));
  app.get("/v1/providers/:id/models", async (context) => {
    const list = await engine.listModels(context.req.param("id"));
    return list ? context.json(list) : notFound(context, "provider");
  });
  app.post("/v1/providers/:id/resume", (context) =>
    engine.resumeProvider(context.req.param("id")) ? context.json({ ok: true }) : notFound(context, "provider"),
  );

  app.post("/v1/stop", (context) => {
    if (control === undefined) return notHere(context);
    // Leave time for this answer to arrive first.
    setTimeout(control.stop, STOP_DELAY_MS);
    return context.json({ ok: true });
  });
  app.get("/v1/startup", async (context) => (control === undefined ? notHere(context) : context.json({ enabled: await control.startup.isOn() })));
  app.patch("/v1/startup", async (context) => {
    if (control === undefined) return notHere(context);
    await control.startup.set((await readBody(context, z.strictObject({ enabled: z.boolean() }))).enabled);
    return context.json({ enabled: await control.startup.isOn() });
  });

  app.post("/v1/generate", async (context) => {
    const request = await readBody(context, generateRequestSchema);
    // Closing the connection cancels the job, so an abandoned request does not use up the plan.
    return context.json(await engine.generate(request, context.req.raw.signal));
  });

  app.post("/v1/jobs", async (context) => {
    const { job, created } = engine.createJob(await readBody(context, jobRequestSchema));
    return context.json(job, created ? 201 : 200);
  });
  app.get("/v1/jobs", (context) => {
    const query = listQuerySchema.safeParse(context.req.query());
    if (!query.success) throw new RunnerError("invalid_request", describeIssues(query.error));
    const { status, limit } = query.data;
    return context.json({ jobs: engine.listJobs({ limit, ...(status === undefined ? {} : { status }) }) });
  });
  app.get("/v1/jobs/:id", (context) => {
    const job = engine.getJob(context.req.param("id"));
    return job ? context.json(job) : notFound(context, "job");
  });
  app.post("/v1/jobs/:id/cancel", (context) => {
    const job = engine.cancelJob(context.req.param("id"));
    return job ? context.json(job) : notFound(context, "job");
  });
  app.post("/v1/jobs/:id/retry", (context) => {
    const job = engine.retryJob(context.req.param("id"));
    return job ? context.json(job) : notFound(context, "job");
  });

  app.post("/v1/schedules", async (context) =>
    context.json(engine.createSchedule(await readBody(context, scheduleRequestSchema)), 201),
  );
  app.get("/v1/schedules", (context) => context.json({ schedules: engine.listSchedules() }));
  app.patch("/v1/schedules/:id", async (context) => {
    const { enabled } = await readBody(context, z.strictObject({ enabled: z.boolean() }));
    const schedule = engine.setScheduleEnabled(context.req.param("id"), enabled);
    return schedule ? context.json(schedule) : notFound(context, "schedule");
  });
  app.delete("/v1/schedules/:id", (context) =>
    engine.deleteSchedule(context.req.param("id")) ? context.json({ ok: true }) : notFound(context, "schedule"),
  );

  return app;
}
