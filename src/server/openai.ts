import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { RunnerError, toRunnerError } from "../errors.js";
import type { AnswerListener, JobEngine } from "../jobs/engine.js";
import type { Logger } from "../logger.js";
import { describeIssues, type GenerateResult } from "../schemas.js";
import { chatRequestSchema, toGenerateRequest, UnknownModelError } from "./chat.js";
import { retryAfter, STATUS_BY_CODE, type ErrorStatus } from "./errors.js";

/** Most problems, such as a reached limit, show up this fast and can still get a proper error status. */
const FAST_FAILURE_MS = 5_000;
/** Shorter than the silence after which common apps and proxies give up. */
const KEEP_ALIVE_MS = 10_000;

type Answer = GenerateResult & { jobId: string };
type Failure = { status: ErrorStatus; error: Record<string, unknown>; resetAt?: Date | undefined };

function describeFailure(cause: unknown, logger: Logger): Failure {
  if (cause instanceof UnknownModelError) {
    return { status: 404, error: { message: cause.message, type: "invalid_request_error", code: "model_not_found", param: "model" } };
  }
  if (cause instanceof RunnerError) {
    const status = STATUS_BY_CODE[cause.code];
    const type = status === 429 ? "rate_limit_error" : status < 500 ? "invalid_request_error" : "server_error";
    return { status, error: { ...cause.toDetails(), type, param: null }, resetAt: cause.resetAt };
  }
  logger.warn("chat request failed", { reason: toRunnerError(cause).message });
  return {
    status: 500,
    error: { message: "Something went wrong in hari-runner. Check its log.", type: "server_error", code: "internal_error", param: null },
  };
}

function failureResponse(context: Context, { status, error, resetAt }: Failure): Response {
  // OpenAI's libraries repeat failed requests by themselves. The engine has already done that where it makes sense.
  context.header("x-should-retry", "false");
  if (resetAt) context.header("Retry-After", retryAfter(resetAt));
  return context.json({ error }, status);
}

/** With a schema, send the checked JSON rather than the raw text, which may have words around it. */
const contentOf = (answer: Answer): string => (answer.json === undefined ? answer.text : JSON.stringify(answer.json));

const modelOf = (answer: Answer): string => (answer.model === undefined ? answer.provider : `${answer.provider}/${answer.model}`);

/** Extra information that OpenAI's format has no place for. Apps that do not know it ignore it. */
const extrasOf = ({ provider, jobId, warnings, steps }: Answer): Record<string, unknown> => ({
  hari_runner: { provider, jobId, warnings, ...(steps === undefined ? {} : { steps }) },
});

const nowInSeconds = (): number => Math.floor(Date.now() / 1000);

function completion(answer: Answer): Record<string, unknown> {
  return {
    id: `chatcmpl-${answer.jobId}`,
    object: "chat.completion",
    created: nowInSeconds(),
    model: modelOf(answer),
    choices: [{ index: 0, message: { role: "assistant", content: contentOf(answer), refusal: null }, logprobs: null, finish_reason: "stop" }],
    ...extrasOf(answer),
  };
}

/**
 * Turns an answer into OpenAI's stream events. Some providers hand it over in pieces while they write.
 * The others give it in one go, and then it is one piece at the end.
 */
class AnswerStream {
  private readonly created = nowInSeconds();
  private readonly waiting: unknown[] = [];
  private sent = "";
  private deliver: ((event: unknown) => void) | undefined;
  /** Settles when the first piece is there. */
  readonly started: Promise<void>;
  private markStarted: () => void = () => undefined;

  constructor() {
    this.started = new Promise((resolve) => { this.markStarted = resolve; });
  }

  readonly add: AnswerListener = (piece, { jobId, provider }) => {
    // The finished answer has no space around it, so the first piece should not have any either.
    const text = this.sent === "" ? piece.trimStart() : piece;
    if (text === "") return;
    this.sendText(text, jobId, provider);
    this.markStarted();
  };

  /** Hand over what is there already, and from now on every event at once. */
  open(deliver: (event: unknown) => void): void {
    this.waiting.splice(0).forEach(deliver);
    this.deliver = deliver;
  }

  finish(answer: Answer): void {
    const whole = contentOf(answer);
    if (whole.startsWith(this.sent)) {
      const rest = whole.slice(this.sent.length);
      if (rest !== "") this.sendText(rest, answer.jobId, modelOf(answer));
    } else if (!this.sent.trimEnd().endsWith(whole)) {
      // The provider lost its connection and began again, so the pieces are not the answer it finished with.
      throw new RunnerError("provider_error", "The answer was started over halfway. Please ask again.", { provider: answer.provider });
    }
    this.send({ ...this.base(answer.jobId, modelOf(answer)), choices: [{ index: 0, delta: {}, finish_reason: "stop" }], ...extrasOf(answer) });
  }

  private sendText(content: string, jobId: string, model: string): void {
    const delta = this.sent === "" ? { role: "assistant", content } : { content };
    this.sent += content;
    this.send({ ...this.base(jobId, model), choices: [{ index: 0, delta, finish_reason: null }] });
  }

  private base(jobId: string, model: string): Record<string, unknown> {
    return { id: `chatcmpl-${jobId}`, object: "chat.completion.chunk", created: this.created, model };
  }

  private send(event: unknown): void {
    if (this.deliver === undefined) this.waiting.push(event);
    else this.deliver(event);
  }
}

function streamResponse(answering: Promise<Answer>, pieces: AnswerStream, onClosed: () => void, logger: Logger): Response {
  const encoder = new TextEncoder();
  let keepAlive: NodeJS.Timeout | undefined;
  let open = true;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string): void => {
        if (open) controller.enqueue(encoder.encode(`${text}\n\n`));
      };
      const end = (): void => {
        clearInterval(keepAlive);
        send("data: [DONE]");
        if (open) controller.close();
        open = false;
      };
      send(": waiting for the answer");
      pieces.open((event) => { send(`data: ${JSON.stringify(event)}`); });
      keepAlive = setInterval(() => { send(": still working"); }, KEEP_ALIVE_MS);
      answering
        .then((answer) => { pieces.finish(answer); })
        .catch((error: unknown) => { send(`data: ${JSON.stringify({ error: describeFailure(error, logger).error })}`); })
        .finally(end);
    },
    cancel() {
      open = false;
      clearInterval(keepAlive);
      onClosed();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
}

/** An OpenAI-style API, so that apps made for OpenAI can use the runner by changing their base URL. */
export function createOpenAiRoutes(engine: JobEngine, logger: Logger): Hono {
  const routes = new Hono();

  routes.onError((error, context) => {
    if (error instanceof HTTPException) throw error;
    return failureResponse(context, describeFailure(error, logger));
  });

  routes.get("/models", (context) =>
    context.json({
      object: "list",
      data: ["default", ...engine.listProviderIds()].map((id) => ({ id, object: "model", created: 0, owned_by: "hari-runner" })),
    }),
  );

  routes.post("/chat/completions", async (context) => {
    const body: unknown = await context.req.json().catch((error: unknown) => {
      if (error instanceof HTTPException) throw error;
      throw new RunnerError("invalid_request", "The request body is not valid JSON.", { cause: error });
    });
    const chat = chatRequestSchema.safeParse(body);
    if (!chat.success) throw new RunnerError("invalid_request", describeIssues(chat.error));
    const request = toGenerateRequest(chat.data, engine.listProviderIds());

    // Closing the connection cancels the job, so an abandoned request does not use up the plan.
    const closed = new AbortController();
    const signal = AbortSignal.any([context.req.raw.signal, closed.signal]);
    if (chat.data.stream !== true) return context.json(completion(await engine.generate(request, signal)));

    const pieces = new AnswerStream();
    const answering = engine.generate(request, signal, pieces.add);

    let timer: NodeJS.Timeout | undefined;
    const slow = new Promise<void>((resolve) => { timer = setTimeout(resolve, FAST_FAILURE_MS); });
    try {
      await Promise.race([answering, pieces.started, slow]);
    } finally {
      clearTimeout(timer);
    }
    return streamResponse(answering, pieces, () => { closed.abort(); }, logger);
  });

  return routes;
}
