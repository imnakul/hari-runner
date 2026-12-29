import { z } from "zod";
import type { OpenAiProviderConfig } from "../../config.js";
import { errorMessage, RunnerError } from "../../errors.js";
import { readKey } from "../../keys.js";
import { modelNameSchema, type ModelOption } from "../../schemas.js";
import { classifyMessage } from "../classify.js";
import { describeSchema } from "../prompt.js";
import type { LoginCommand, Provider, ProviderCheck, ProviderOutput, ProviderRequest } from "../types.js";

const CHECK_TIMEOUT_MS = 8_000;

const errorSchema = z.object({ error: z.union([z.string(), z.object({ message: z.string() })]) });

const modelsSchema = z.object({ data: z.array(z.object({ id: modelNameSchema }).or(z.unknown().transform(() => undefined))) });

const answerSchema = z.object({
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullish(),
        message: z.object({ content: z.string().nullish(), refusal: z.string().nullish() }),
      }),
    )
    .min(1),
});

/** Any service with an OpenAI-style API, such as OpenRouter, Groq or Ollama. It can only write text. */
export class OpenAiProvider implements Provider {
  readonly id: string;
  readonly label: string;
  readonly supportsAgent = false;
  readonly files = { images: true, pdfs: false };
  readonly model: string | undefined;
  private readonly config: OpenAiProviderConfig;
  private readonly home: string;

  /** `home` is the runner's own data folder, where `hari-runner login` saves the key. */
  constructor(id: string, config: OpenAiProviderConfig, home: string) {
    this.id = id;
    this.label = config.label ?? id;
    this.model = config.model;
    this.config = config;
    this.home = home;
  }

  async listModels(): Promise<ModelOption[]> {
    const response = await fetch(this.address("models"), { headers: this.headers(this.key()), redirect: "error", signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    const { data } = modelsSchema.parse(await response.json());
    return data.flatMap((model) => (model === undefined ? [] : [{ id: model.id, label: model.id, efforts: [] }]));
  }

  async check(): Promise<ProviderCheck> {
    const base = {
      id: this.id,
      label: this.label,
      auth: this.config.needsKey ? ("api-key" as const) : ("none" as const),
      agent: this.supportsAgent,
      installed: true,
    };
    const loginHelp = `Run \`hari-runner login ${this.id}\`.`;
    const key = this.key();
    if (this.config.needsKey && key === undefined) return { ...base, login: "signed-out", help: loginHelp, warnings: [] };
    const warnings = this.model === undefined ? ["No default model is set, so each request must name one."] : [];
    try {
      const response = await fetch(this.address("models"), { headers: this.headers(key), redirect: "error", signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) return { ...base, login: "signed-out", help: `The key was not accepted. ${loginHelp}`, warnings };
      return { ...base, login: "signed-in", warnings };
    } catch {
      return { ...base, login: "unknown", help: `No answer from ${this.config.baseUrl}. Is it running, and are you online?`, warnings };
    }
  }

  async generate(request: ProviderRequest, signal: AbortSignal): Promise<ProviderOutput> {
    const fail = (code: RunnerError["code"], message: string, more: { resetAt?: Date; cause?: unknown } = {}): RunnerError =>
      new RunnerError(code, message, { provider: this.id, ...more });
    const model = request.model ?? this.model;
    if (model === undefined) throw fail("invalid_request", `Choose a model for ${this.label}, in the request or as its "model" in the config.`);
    const key = this.key();
    if (this.config.needsKey && key === undefined) throw fail("login_required", `No API key for ${this.label}. Run \`hari-runner login ${this.id}\`.`);

    let response: Response;
    let body: string;
    try {
      response = await fetch(this.address("chat/completions"), {
        method: "POST",
        headers: { ...this.headers(key), "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          stream: false,
          messages: [
            ...(request.system === undefined ? [] : [{ role: "system", content: request.system }]),
            // Not every service enforces a schema, so ask in words. The engine checks the answer.
            { role: "user", content: userContent(request) },
          ],
        }),
        // Never pass the key on to another address.
        redirect: "error",
        signal,
      });
      body = await response.text();
    } catch (error) {
      if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : fail("cancelled", "Stopped.");
      throw fail("provider_error", `Could not reach ${this.label}: ${errorMessage(error)}`, { cause: error });
    }

    const data = parseJson(body);
    // Some services report a failure inside a normal 200 answer.
    const problem = errorSchema.safeParse(data).data?.error;
    if (!response.ok || problem !== undefined) {
      const message = (typeof problem === "string" ? problem : problem?.message) ?? `${this.label} answered with status ${response.status}.`;
      throw this.explain(response, message);
    }
    const answer = answerSchema.safeParse(data).data;
    const choice = answer?.choices[0];
    if (choice === undefined) throw fail("provider_error", `${this.label} sent an answer hari-runner does not understand. Is its address right?`);
    if (choice.message.refusal || choice.finish_reason === "content_filter") throw fail("refused", choice.message.refusal ?? "The AI declined this request.");
    if (choice.finish_reason === "length") throw fail("invalid_output", "The answer was cut off because it was too long.");
    if (choice.finish_reason === "error") throw fail("provider_error", `${this.label} stopped in the middle of the answer.`);
    const text = choice.message.content?.trim() ?? "";
    if (text === "") throw fail("invalid_output", "The AI returned an empty answer.");
    return { text, model: answer?.model ?? model, warnings: [] };
  }

  /** Sign-in is a saved key, which `hari-runner login` asks for itself. */
  loginCommand(): LoginCommand | undefined {
    return undefined;
  }

  private key(): string | undefined {
    return this.config.needsKey ? readKey(this.home, this.id, this.config.keyVariable) : undefined;
  }

  private address(path: string): string {
    return `${this.config.baseUrl.replace(/\/+$/, "")}/${path}`;
  }

  private headers(key: string | undefined): Record<string, string> {
    return key === undefined ? {} : { Authorization: `Bearer ${key}` };
  }

  private explain(response: Response, message: string): RunnerError {
    const resetAt = resetTime(response.headers, Date.now());
    const make = (code: RunnerError["code"]): RunnerError =>
      new RunnerError(code, message, { provider: this.id, ...(code === "limit_reached" && resetAt !== undefined ? { resetAt } : {}) });
    switch (response.status) {
      case 401: return make("login_required");
      // Also used when a safety filter stopped the prompt, which signing in again would not fix.
      case 403: return make(/moderat|flagged|safety|policy/i.test(message) ? "refused" : "login_required");
      // 402 means that the credit has run out.
      case 402: case 429: return make("limit_reached");
      case 404: return make("model_unavailable");
      case 400: case 413: case 422: return make(classifyMessage(this.id, message).code === "model_unavailable" ? "model_unavailable" : "invalid_request");
      default: return response.ok ? classifyMessage(this.id, message) : make("provider_error");
    }
  }
}

/** Plain text where possible, because not every service understands a list of parts. */
function userContent({ prompt, schema, files }: ProviderRequest): string | object[] {
  const text = schema === undefined ? prompt : `${prompt}\n\n${describeSchema(schema)}`;
  if (files === undefined) return text;
  const images = files.map(({ type, data }) => ({ type: "image_url", image_url: { url: `data:${type};base64,${data.toString("base64")}` } }));
  return [...images, { type: "text", text }];
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** `Retry-After` holds seconds or a date. `X-RateLimit-Reset` holds a time in seconds or milliseconds. */
export function resetTime(headers: Headers, now: number): Date | undefined {
  const after = headers.get("retry-after");
  if (after !== null) {
    const time = /^\d+(\.\d+)?$/.test(after) ? now + Number(after) * 1000 : Date.parse(after);
    if (Number.isFinite(time)) return new Date(time);
  }
  const reset = Number(headers.get("x-ratelimit-reset") ?? Number.NaN);
  if (reset > 1e12) return new Date(reset);
  return reset > 1e9 ? new Date(reset * 1000) : undefined;
}
