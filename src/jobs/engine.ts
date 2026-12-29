import { randomUUID } from "node:crypto";
import { hasImages, prepareAttachments, readAttachments, type AttachedFile } from "../attachments/index.js";
import type { Attachment } from "../attachments/text.js";
import type { RunnerConfig } from "../config.js";
import { RunnerError, toRunnerError } from "../errors.js";
import type { Logger } from "../logger.js";
import type { Provider } from "../providers/types.js";
import {
  type GenerateRequest,
  type GenerateResult,
  type Job,
  type JobRequest,
  type JobStatus,
  type ModelList,
  type ModelOption,
  type ProviderStatus,
  type SavedRequest,
  type Schedule,
  type ScheduleRequest,
} from "../schemas.js";
import { assertValidCron, latestDueRun, nextRun } from "./cron.js";
import { contains, resolveAgentFolder } from "./folders.js";
import { assertValidSchema, parseStructured } from "./output.js";
import { toJob, toSchedule, type JobStore, type NewJob, type StoredJob } from "./store.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const TICK_MS = 1_000;
const DEFAULT_TIMEOUT_SECONDS = 180;
const DEFAULT_AGENT_TIMEOUT_SECONDS = 30 * 60;
const MAX_STEPS = 500;
const DEFAULT_USEFUL_MINUTES = 24 * 60;
const DIRECT_REQUEST_QUEUE_MS = 10 * MINUTE;
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [5_000, 30_000] as const;
/** Used when a provider says the plan limit is reached but not when it resets. */
const UNKNOWN_LIMIT_WAIT_MS = 15 * MINUTE;
/** How often to try again without a login, in case the user signed in through the provider's own app. */
const LOGIN_RETRY_MS = 15 * MINUTE;
const LIMIT_GRACE_MS = 30_000;
const MAX_LIMIT_WAIT_MS = 8 * DAY;
const PRUNE_EVERY_MS = 60 * MINUTE;
const DUE_BATCH = 50;

/** Worth trying again on the same provider. */
const RETRYABLE = new Set<RunnerError["code"]>(["provider_error", "timeout", "invalid_output"]);
/** This provider cannot do the job, but an allowed fallback might. */
const PROVIDER_CANNOT = new Set<RunnerError["code"]>(["not_installed", "billing_mismatch", "model_unavailable", "tool_blocked"]);
/** The runner ended the run, so the provider had no chance to say how far it got. */
const CUT_OFF = new Set<RunnerError["code"]>(["timeout", "cancelled"]);
const FINISHED = new Set<JobStatus>(["succeeded", "failed", "missed", "cancelled"]);

type Hold = { reason: "limit" | "login"; until: number };

/** Hears the answer piece by piece, and which job and provider it comes from. */
/** Asking a tool for its models can take seconds, and they rarely change. */
const MODELS_KEPT_MS = 10 * 60_000;

export type AnswerListener = (piece: string, from: { jobId: string; provider: string }) => void;

type RunningJob = { provider: string; folder: string | undefined; controller: AbortController; done: Promise<void> };

export type EngineOptions = {
  store: JobStore;
  providers: readonly Provider[];
  config: RunnerConfig;
  logger: Logger;
  /** Replaced in tests. */
  now?: () => number;
  retryDelaysMs?: readonly number[];
};

const overlap = (one: string, other: string): boolean => contains(one, other) || contains(other, one);

/** An agent that stopped part-way. Doing the work twice could do harm, so a person decides what happens next. */
function agentStopped(cause: RunnerError, steps: readonly string[]): RunnerError {
  return new RunnerError(
    "agent_stopped",
    `The agent stopped before it finished, and may already have changed things, so it was not started again. Reason: ${cause.message} Check the folder, then retry the job if you want to.`,
    { steps, cause, ...(cause.resetAt === undefined ? {} : { resetAt: cause.resetAt }) },
  );
}

type ReadRequest = { request: SavedRequest; files: AttachedFile[] };

/** Take the attachments out of a new request, leaving facts about them in their place. */
function readRequest({ attachments, ...request }: GenerateRequest): ReadRequest {
  if (attachments === undefined || attachments.length === 0) return { request, files: [] };
  const files = readAttachments(attachments);
  return { request: { ...request, attachments: files.map((file) => file.info) }, files };
}

/**
 * Decides when each job runs, on which provider, and what happens when it fails.
 *
 * - Every job has a "useful until" time. Past that it is marked missed, whatever held it up.
 * - A plan limit or a missing login holds the provider, not just the one job.
 * - Another provider is used only if the request or the config lists it as a fallback.
 * - An answer that someone has already started reading is never started over.
 * - Text jobs are safe to repeat. An agent job is repeated only while it cannot have changed anything yet.
 */
export class JobEngine {
  private readonly store: JobStore;
  private readonly providers: ReadonlyMap<string, Provider>;
  private readonly models = new Map<string, { models: ModelOption[]; until: number }>();
  private readonly config: RunnerConfig;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly retryDelaysMs: readonly number[];
  private readonly holds = new Map<string, Hold>();
  private readonly running = new Map<string, RunningJob>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly listeners = new Map<string, AnswerListener>();
  private timer: NodeJS.Timeout | undefined;
  private lastPrune = 0;
  private stopping = false;

  constructor(options: EngineOptions) {
    this.store = options.store;
    this.providers = new Map(options.providers.map((provider) => [provider.id, provider]));
    this.config = options.config;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  }

  start(): void {
    const now = this.now();
    for (const job of this.store.interruptedJobs()) {
      if (job.request.agentFolder === undefined) continue;
      this.store.finish(job.id, now, {
        status: "failed",
        error: agentStopped(new RunnerError("cancelled", "hari-runner closed unexpectedly."), []).toDetails(),
      });
    }
    const recovered = this.store.recoverInterrupted(now);
    if (recovered > 0) this.logger.info("restarting interrupted jobs", { count: recovered });
    for (const id of this.store.abandonedJobIds()) {
      this.store.finish(id, now, {
        status: "cancelled",
        error: { code: "cancelled", message: "The runner restarted while the caller was waiting." },
      });
    }
    for (const { provider, until } of this.store.activeLimits(now)) this.holds.set(provider, { reason: "limit", until });
    // Login holds are not saved, so a restart always tries again.
    this.store.wakeWaiting(now);
    // A short tick rather than one long timer, because long timers drift when a laptop sleeps.
    this.timer = setInterval(() => { this.tick(); }, TICK_MS);
    this.tick();
  }

  /** Stop cleanly. Running jobs go back in the queue for next time. */
  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    const running = [...this.running.values()];
    for (const job of running) job.controller.abort(new RunnerError("cancelled", "The runner is shutting down."));
    await Promise.allSettled(running.map((job) => job.done));
  }

  createJob(request: JobRequest): { job: Job; created: boolean } {
    const { runAt, usefulForMinutes, idempotencyKey, ...asked } = request;
    const read = readRequest(asked);
    if (idempotencyKey !== undefined) {
      const existing = this.store.findByKey(idempotencyKey);
      if (existing) {
        if (JSON.stringify(existing.request) !== JSON.stringify(read.request)) {
          throw new RunnerError("invalid_request", "This idempotencyKey was already used for a different request.");
        }
        return { job: toJob(existing), created: false };
      }
    }
    const now = this.now();
    const start = runAt === undefined ? now : Date.parse(runAt);
    const usefulUntil = start + (usefulForMinutes ?? DEFAULT_USEFUL_MINUTES) * MINUTE;
    if (usefulUntil < now) throw new RunnerError("invalid_request", "runAt is too far in the past for this job to be useful.");
    const job = this.store.insertJob({
      ...this.newJob(this.accept(read), now),
      idempotencyKey: idempotencyKey ?? null,
      runAt: start,
      usefulUntil,
    });
    this.pump();
    return { job: toJob(this.store.getJob(job.id) ?? job), created: true };
  }

  /**
   * Generate now and wait for the answer. Fails fast on a plan limit instead of waiting hours.
   * `onText` hears a plain text answer while it is written, if the provider can do that.
   */
  async generate(request: GenerateRequest, signal?: AbortSignal, onText?: AnswerListener): Promise<GenerateResult & { jobId: string }> {
    const now = this.now();
    const { id } = this.store.insertJob({
      ...this.newJob(this.accept(readRequest(request)), now),
      onHold: "fail",
      runAt: now,
      usefulUntil: now + DIRECT_REQUEST_QUEUE_MS,
    });
    if (onText !== undefined) this.listeners.set(id, onText);
    const cancel = (): void => { this.cancelJob(id); };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const finished = this.whenFinished(id);
      if (signal?.aborted) cancel();
      this.pump();
      await finished;
    } finally {
      this.listeners.delete(id);
      signal?.removeEventListener("abort", cancel);
    }
    const job = this.store.getJob(id);
    if (job?.result) return { ...job.result, jobId: id };
    const error = job?.error;
    throw new RunnerError(error?.code ?? "provider_error", error?.message ?? "The job did not finish.", {
      ...(error?.provider === undefined ? {} : { provider: error.provider }),
      ...(error?.resetAt === undefined ? {} : { resetAt: new Date(error.resetAt) }),
      ...(error?.steps === undefined ? {} : { steps: error.steps }),
    });
  }

  getJob(id: string): Job | undefined {
    const job = this.store.getJob(id);
    return job && toJob(job);
  }

  listJobs(filter: { status?: JobStatus; limit: number }): Job[] {
    return this.store.listJobs(filter).map(toJob);
  }

  /** Cancel a queued or running job. Finished jobs are returned unchanged. */
  cancelJob(id: string): Job | undefined {
    const job = this.store.getJob(id);
    if (job === undefined || FINISHED.has(job.status)) return job && toJob(job);
    this.finish(job, { status: "cancelled", error: { code: "cancelled", message: "Cancelled." } });
    this.running.get(id)?.controller.abort(new RunnerError("cancelled", "Cancelled."));
    return this.getJob(id);
  }

  /** Run a failed, missed or cancelled job again from the start. */
  retryJob(id: string): Job | undefined {
    const job = this.store.getJob(id);
    if (job === undefined) return undefined;
    if (!FINISHED.has(job.status) || job.status === "succeeded") {
      throw new RunnerError("invalid_request", `A job that is ${job.status} cannot be retried.`);
    }
    if (this.running.has(id)) throw new RunnerError("invalid_request", "This job is still stopping. Try again in a moment.");
    const now = this.now();
    this.store.restart(id, {
      now,
      usefulUntil: now + Math.max(job.usefulUntil - job.runAt, MINUTE),
      providers: this.providersFor(job.request),
    });
    this.pump();
    return this.getJob(id);
  }

  createSchedule(request: ScheduleRequest): Schedule {
    const now = this.now();
    const timezone = request.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    assertValidCron(request.cron, timezone, new Date(now));
    const saved = this.accept(readRequest(request.request));
    return toSchedule(
      this.store.insertSchedule({
        id: randomUUID(),
        name: request.name,
        cron: request.cron,
        timezone,
        usefulForMinutes: request.usefulForMinutes ?? DEFAULT_USEFUL_MINUTES,
        request: saved,
        nextRunAt: nextRun(request.cron, timezone, new Date(now)),
        createdAt: now,
      }),
    );
  }

  listSchedules(): Schedule[] {
    return this.store.listSchedules().map(toSchedule);
  }

  /** Pause or resume. Runs that fell in the pause are not made up. */
  setScheduleEnabled(id: string, enabled: boolean): Schedule | undefined {
    const schedule = this.store.getSchedule(id);
    if (schedule === undefined) return undefined;
    if (schedule.enabled !== enabled) {
      const next = enabled ? nextRun(schedule.cron, schedule.timezone, new Date(this.now())) : null;
      this.store.setScheduleEnabled(id, enabled, next);
    }
    const updated = this.store.getSchedule(id);
    return updated && toSchedule(updated);
  }

  /** Delete a schedule and cancel its unfinished jobs. */
  deleteSchedule(id: string): boolean {
    for (const jobId of this.store.unfinishedJobIds(id)) this.cancelJob(jobId);
    return this.store.deleteSchedule(id);
  }

  /** The providers that are switched on. */
  listProviderIds(): string[] {
    return [...this.providers.keys()];
  }

  async checkProviders(): Promise<ProviderStatus[]> {
    return Promise.all(
      [...this.providers.values()].map(async (provider) => {
        const hold = this.holdFor(provider.id);
        return {
          ...(await provider.check()),
          images: provider.files.images,
          onHold: hold ? { reason: hold.reason, until: new Date(hold.until).toISOString() } : null,
        };
      }),
    );
  }

  /** The models of one provider, or `undefined` when it is not switched on. */
  async listModels(id: string): Promise<ModelList | undefined> {
    const provider = this.providers.get(id);
    if (provider === undefined) return undefined;
    const known = this.models.get(id);
    let models = known !== undefined && known.until > this.now() ? known.models : undefined;
    if (models === undefined) {
      try {
        models = (await provider.listModels?.()) ?? [];
      } catch (error) {
        this.logger.warn("could not list the models", { provider: id, reason: toRunnerError(error).message });
        models = [];
      }
      // An empty list is most likely a hiccup or a missing sign-in, so look again next time.
      if (models.length > 0) this.models.set(id, { models, until: this.now() + MODELS_KEPT_MS });
    }
    return { models, model: provider.model ?? null, effort: provider.effort ?? null };
  }

  /** Release a provider that was on hold, for example after signing in again. */
  resumeProvider(id: string): boolean {
    if (!this.providers.has(id)) return false;
    this.holds.delete(id);
    this.store.clearLimit(id);
    this.store.wakeWaiting(this.now());
    this.pump();
    return true;
  }

  /** One pass over everything time-based. Runs every second, and directly in tests. */
  tick(): void {
    if (this.stopping) return;
    try {
      const now = this.now();
      this.releaseHolds(now);
      this.runSchedules(now);
      this.markMissed(now);
      this.pump();
      if (now - this.lastPrune >= PRUNE_EVERY_MS) {
        this.lastPrune = now;
        this.store.deleteFinishedBefore(now - this.config.keepJobsForDays * DAY);
        this.store.deleteUnusedFiles();
      }
    } catch (error) {
      // One bad tick, such as a full disk, must not stop the runner for good.
      this.logger.warn("tick failed", { reason: toRunnerError(error).message });
    }
  }

  private newJob(request: SavedRequest, now: number): Omit<NewJob, "runAt" | "usefulUntil"> {
    return {
      id: randomUUID(),
      request,
      providers: this.providersFor(request),
      onHold: "wait",
      scheduleId: null,
      idempotencyKey: null,
      createdAt: now,
    };
  }

  /** Check that a new request can run, and put its attachments in the store. */
  private accept({ request, files }: ReadRequest): SavedRequest {
    this.assertRunnable(request);
    for (const { info, data } of files) this.store.saveFile(info.hash, data);
    return request;
  }

  private loadAttachments(request: SavedRequest): Attachment[] {
    return (request.attachments ?? []).map(({ name, type, hash }) => {
      const data = this.store.readFile(hash);
      if (data === undefined) throw new RunnerError("invalid_request", `${name}: the attachment is no longer saved. Send it again.`);
      return { name, type, data };
    });
  }

  private providersFor(request: SavedRequest): string[] {
    // The config's fallback list is for every job, so leave out the ones that cannot do this kind.
    const usual = this.config.fallback.filter((id) => {
      const provider = this.providers.get(id);
      if (provider === undefined) return true;
      return (request.agentFolder === undefined || provider.supportsAgent) && (!hasImages(request.attachments) || provider.files.images);
    });
    return [...new Set([request.provider ?? this.config.defaultProvider, ...(request.fallback ?? usual)])];
  }

  private assertRunnable(request: SavedRequest): void {
    const unknown = this.providersFor(request).filter((id) => !this.providers.has(id));
    if (unknown.length > 0) {
      const known = [...this.providers.keys()].join(", ") || "none";
      throw new RunnerError("invalid_request", `Unknown or switched-off provider: ${unknown.join(", ")}. Available: ${known}.`);
    }
    if (request.agentFolder !== undefined) {
      const textOnly = this.providersFor(request).filter((id) => this.providers.get(id)?.supportsAgent === false);
      if (textOnly.length > 0) throw new RunnerError("invalid_request", `${textOnly.join(", ")} can only write text, so it cannot be used with agentFolder.`);
      resolveAgentFolder(request.agentFolder, this.config.agentFolders);
    }
    if (hasImages(request.attachments)) {
      const blind = this.providersFor(request).filter((id) => this.providers.get(id)?.files.images === false);
      if (blind.length > 0) throw new RunnerError("invalid_request", `${blind.join(", ")} cannot look at images. Choose another provider.`);
    }
    if (request.schema) assertValidSchema(request.schema);
  }

  private holdFor(provider: string): Hold | undefined {
    const hold = this.holds.get(provider);
    return hold && hold.until > this.now() ? hold : undefined;
  }

  private releaseHolds(now: number): void {
    for (const [provider, hold] of this.holds) {
      if (hold.until > now) continue;
      this.holds.delete(provider);
      this.store.clearLimit(provider);
      this.store.wakeWaiting(now);
      this.logger.info("trying provider again", { provider, after: hold.reason });
    }
  }

  private runSchedules(now: number): void {
    for (const schedule of this.store.dueSchedules(now)) {
      if (schedule.nextRunAt === null) continue;
      const { runAt, passedOver } = latestDueRun(schedule.cron, schedule.timezone, schedule.nextRunAt, now);
      // Only the newest run is made up. A week offline must not use up the plan in one morning.
      const busy = this.store.unfinishedJobIds(schedule.id).length > 0;
      this.store.advanceSchedule(schedule.id, {
        nextRunAt: nextRun(schedule.cron, schedule.timezone, new Date(now)),
        lastRunAt: busy ? null : runAt,
        skipped: passedOver + (busy ? 1 : 0),
        job: busy
          ? undefined
          : {
              id: randomUUID(),
              request: schedule.request,
              providers: this.providersFor(schedule.request),
              onHold: "wait",
              scheduleId: schedule.id,
              idempotencyKey: null,
              runAt,
              usefulUntil: runAt + schedule.usefulForMinutes * MINUTE,
              createdAt: now,
            },
      });
      if (busy) this.logger.warn("skipped a run, because the previous one is unfinished", { schedule: schedule.id });
    }
  }

  private markMissed(now: number): void {
    for (const job of this.store.expiredJobs(now)) {
      const reason =
        job.waitingFor === "limit"
          ? "the plan limit did not reset in time"
          : job.waitingFor === "login"
            ? "a provider needed you to sign in"
            : "the computer or runner was off, or other jobs were ahead of it";
      this.finish(job, {
        status: "missed",
        error: { ...job.error, code: "missed", message: `Not run while it was still useful: ${reason}.` },
      });
    }
  }

  private pump(): void {
    if (this.stopping) return;
    for (const job of this.store.dueJobs(this.now(), DUE_BATCH)) {
      if (this.running.size >= this.config.maxConcurrent) return;
      if (job.usefulUntil < this.now() || this.running.has(job.id)) continue;
      this.dispatch(job);
    }
  }

  private dispatch(job: StoredJob): void {
    const usable = job.providers.filter((id) => this.providers.has(id));
    if (usable.length === 0) {
      this.finish(job, {
        status: "failed",
        error: job.error ?? { code: "not_installed", message: "None of this job's providers are switched on." },
      });
      return;
    }
    if (job.attempts >= MAX_ATTEMPTS) {
      this.finish(job, {
        status: "failed",
        error: job.error ?? { code: "provider_error", message: "The runner stopped unexpectedly each time this job ran." },
      });
      return;
    }
    const provider = usable.find((id) => this.holdFor(id) === undefined);
    if (provider === undefined) {
      this.hold(job, usable);
      return;
    }
    const busy = [...this.running.values()].some((other) => other.provider === provider);
    // Being busy is not a reason to switch provider. The job simply waits its turn.
    if (busy) return;
    let folder: string | undefined;
    try {
      // Checked again here, because the folder may have changed since the job was created.
      folder = job.request.agentFolder === undefined ? undefined : resolveAgentFolder(job.request.agentFolder, this.config.agentFolders);
    } catch (error) {
      this.finish(job, { status: "failed", error: toRunnerError(error).toDetails() });
      return;
    }
    // Two agents in one folder would overwrite each other's work.
    const folderBusy = folder !== undefined && [...this.running.values()].some((other) => other.folder !== undefined && overlap(other.folder, folder));
    if (!folderBusy) this.run(job, provider, folder);
  }

  /** Every provider this job may use is on hold. */
  private hold(job: StoredJob, providers: string[]): void {
    const holds = providers.flatMap((id) => {
      const hold = this.holdFor(id);
      return hold ? [{ id, ...hold }] : [];
    });
    const first = holds[0];
    if (first === undefined) return;
    // A limit ends by itself, so it is the better news to report when both kinds are present.
    const limits = holds.filter((hold) => hold.reason === "limit").sort((one, other) => one.until - other.until);
    const limit = limits[0];
    const error = (
      limit === undefined
        ? new RunnerError("login_required", this.loginHelp(first.id), { provider: first.id })
        : new RunnerError("limit_reached", "The plan limit has been reached.", { provider: limit.id, resetAt: new Date(limit.until) })
    ).toDetails();
    if (job.onHold === "fail") {
      this.finish(job, { status: "failed", error });
      return;
    }
    this.store.requeue(job.id, {
      at: Math.min(...holds.map((hold) => hold.until)),
      waitingFor: limit === undefined ? "login" : "limit",
      providers: job.providers,
      attempts: job.attempts,
      error,
    });
  }

  private loginHelp(provider: string): string {
    const usesKey = Object.entries(this.config.providers).some(([id, entry]) => id === provider && "auth" in entry && entry.auth === "api-key");
    return usesKey ? `The API key for ${provider} is missing or was not accepted.` : `Sign-in is needed. Run \`hari-runner login ${provider}\`.`;
  }

  private run(job: StoredJob, providerId: string, folder: string | undefined): void {
    const provider = this.providers.get(providerId);
    if (provider === undefined) return;
    const controller = new AbortController();
    this.store.markRunning(job.id, this.now());
    this.logger.info("job started", { job: job.id, provider: providerId });
    const done = this.execute(job, provider, controller, folder)
      .catch((error: unknown) => {
        this.logger.warn("could not save a job's outcome", { job: job.id, reason: toRunnerError(error).message });
      })
      .finally(() => {
        this.running.delete(job.id);
        this.pump();
      });
    this.running.set(job.id, { provider: providerId, folder, controller, done });
  }

  private async execute(job: StoredJob, provider: Provider, controller: AbortController, folder: string | undefined): Promise<void> {
    const isAgent = folder !== undefined;
    const { system, model, effort, schema, timeoutSeconds = isAgent ? DEFAULT_AGENT_TIMEOUT_SECONDS : DEFAULT_TIMEOUT_SECONDS } = job.request;
    const steps: string[] = [];
    // JSON is checked as a whole, and an agent's words between its steps are not the answer.
    const listener = schema === undefined && !isAgent ? this.listeners.get(job.id) : undefined;
    let heard = false;
    const onText = listener && ((piece: string): void => {
      if (piece === "" || controller.signal.aborted) return;
      heard = true;
      listener(piece, { jobId: job.id, provider: provider.id });
    });
    const timeout = setTimeout(() => {
      controller.abort(new RunnerError("timeout", `No answer after ${timeoutSeconds} seconds.`, { provider: provider.id }));
    }, timeoutSeconds * 1_000);
    // A model name belongs to one provider, so fallbacks use their own default.
    const isMain = provider.id === (job.request.provider ?? this.config.defaultProvider);
    try {
      const { prompt, files } = await prepareAttachments(job.request.prompt, this.loadAttachments(job.request), provider.files);
      controller.signal.throwIfAborted();
      const output = await provider.generate(
        {
          prompt,
          ...(files.length === 0 ? {} : { files }),
          ...(system === undefined ? {} : { system }),
          ...(model === undefined || !isMain ? {} : { model }),
          ...(effort === undefined || !isMain || !provider.takesEffort ? {} : { effort }),
          ...(schema === undefined ? {} : { schema }),
          ...(isAgent ? { agentFolder: folder } : {}),
        },
        controller.signal,
        (step) => {
          if (steps.length < MAX_STEPS) steps.push(step);
        },
        onText,
      );
      const json = schema === undefined ? undefined : parseStructured(schema, output);
      if (this.isCancelled(job.id)) return;
      this.finish(job, {
        status: "succeeded",
        result: {
          text: output.text,
          ...(json === undefined ? {} : { json }),
          provider: provider.id,
          ...(output.model === undefined ? {} : { model: output.model }),
          warnings:
            effort === undefined || !isMain || provider.takesEffort
              ? output.warnings
              : [...output.warnings, `${provider.label} cannot be told how hard to think, so "effort" was left out.`],
          ...(isAgent ? { steps } : {}),
        },
      });
      this.logger.info("job succeeded", { job: job.id, provider: provider.id });
    } catch (error) {
      this.handleFailure(job, provider.id, toRunnerError(error, provider.id), steps, heard);
    } finally {
      clearTimeout(timeout);
    }
  }

  private isCancelled(id: string): boolean {
    return this.store.getJob(id)?.status === "cancelled";
  }

  private handleFailure(job: StoredJob, provider: string, error: RunnerError, steps: readonly string[], heard: boolean): void {
    if (this.isCancelled(job.id)) return;
    const now = this.now();
    const details = { ...error.toDetails(), provider };
    const again = (at: number, change: { providers?: string[]; attempts?: number } = {}): void => {
      if (heard) {
        this.finish(job, { status: "failed", error: details });
        return;
      }
      this.store.requeue(job.id, {
        at,
        waitingFor: null,
        providers: change.providers ?? job.providers,
        attempts: change.attempts ?? job.attempts,
        error: details,
      });
    };

    // Not every tool reports a step before it has finished, so after a cut-off an agent may have started.
    const mayHaveActed = job.request.agentFolder !== undefined && (steps.length > 0 || CUT_OFF.has(error.code));
    if (mayHaveActed) {
      this.logger.warn("agent stopped", { job: job.id, provider, code: error.code, steps: steps.length });
      if (error.code === "limit_reached") this.holdForLimit(provider, now, error.resetAt);
      this.finish(job, { status: "failed", error: { ...agentStopped(error, steps).toDetails(), provider } });
      return;
    }

    if (error.code === "cancelled" && this.stopping) {
      this.store.requeue(job.id, { at: now, waitingFor: null, providers: job.providers, attempts: job.attempts, error: null });
      return;
    }
    this.logger.warn("job attempt failed", { job: job.id, provider, code: error.code });

    if (error.code === "limit_reached") {
      this.holdForLimit(provider, now, error.resetAt);
      again(now);
      return;
    }
    if (error.code === "login_required") {
      this.holds.set(provider, { reason: "login", until: now + LOGIN_RETRY_MS });
      again(now);
      return;
    }
    if (RETRYABLE.has(error.code)) {
      const attempts = job.attempts + 1;
      if (attempts < MAX_ATTEMPTS) {
        const delay = this.retryDelaysMs[attempts - 1] ?? 0;
        again(now + delay + Math.floor(Math.random() * delay * 0.2), { attempts });
        return;
      }
    }
    const others = job.providers.filter((id) => id !== provider);
    if (others.length > 0 && (RETRYABLE.has(error.code) || PROVIDER_CANNOT.has(error.code))) {
      again(now, { providers: others, attempts: 0 });
      return;
    }
    this.finish(job, { status: "failed", error: details });
  }

  private holdForLimit(provider: string, now: number, resetAt: Date | undefined): void {
    const wanted = resetAt === undefined ? now + UNKNOWN_LIMIT_WAIT_MS : resetAt.getTime() + LIMIT_GRACE_MS;
    // Guards against a reset time that is in the past or absurdly far away.
    const until = Math.min(Math.max(wanted, now + MINUTE), now + MAX_LIMIT_WAIT_MS);
    this.holds.set(provider, { reason: "limit", until });
    this.store.saveLimit(provider, until);
    this.logger.warn("plan limit reached", { provider, until: new Date(until).toISOString() });
  }

  private finish(job: StoredJob, outcome: Parameters<JobStore["finish"]>[2]): void {
    this.store.finish(job.id, this.now(), outcome);
    const waiting = this.waiters.get(job.id);
    this.waiters.delete(job.id);
    waiting?.forEach((notify) => { notify(); });
  }

  private whenFinished(id: string): Promise<void> {
    return new Promise((resolve) => {
      const waiting = this.waiters.get(id) ?? new Set();
      waiting.add(resolve);
      this.waiters.set(id, waiting);
    });
  }
}
