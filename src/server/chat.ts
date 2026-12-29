import { z } from "zod";
import { RunnerError } from "../errors.js";
import { describeIssues, generateRequestSchema, type AttachmentInput, type GenerateRequest } from "../schemas.js";

/** Names an app may send to get the default provider. */
const DEFAULT_MODEL_NAMES = new Set(["default", "auto", "hari-runner"]);

const partSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
  image_url: z.object({ url: z.string() }).optional(),
  file: z.object({ filename: z.string().optional(), file_data: z.string().optional() }).optional(),
});

const messageSchema = z.object({
  role: z.string(),
  content: z.union([z.string(), z.array(partSchema)]).nullish(),
  tool_calls: z.array(z.unknown()).nullish(),
});

type Message = z.infer<typeof messageSchema>;

/**
 * The parts of an OpenAI chat request that matter here. Settings such as `temperature` or
 * `max_tokens` are accepted but have no effect, because the coding tools offer no such controls.
 */
export const chatRequestSchema = z.object({
  model: z.string().default("default"),
  messages: z.array(messageSchema).min(1),
  stream: z.boolean().nullish(),
  n: z.number().nullish(),
  tools: z.array(z.unknown()).nullish(),
  functions: z.array(z.unknown()).nullish(),
  tool_choice: z.unknown().optional(),
  response_format: z
    .discriminatedUnion("type", [
      z.object({ type: z.literal("text") }),
      z.object({ type: z.literal("json_object") }),
      z.object({ type: z.literal("json_schema"), json_schema: z.object({ schema: z.record(z.string(), z.unknown()) }) }),
    ])
    .nullish(),
  // hari-runner's own extras, with the same meaning as in /v1/generate.
  fallback: z.unknown().optional(),
  agentFolder: z.unknown().optional(),
  timeoutSeconds: z.unknown().optional(),
  // OpenAI's two lowest levels exist nowhere else.
  reasoning_effort: z.unknown().transform((effort) => (effort === "none" || effort === "minimal" ? "low" : effort)).optional(),
});

export type ChatRequest = z.infer<typeof chatRequestSchema>;

/** The app asked for a model that no provider here offers. OpenAI answers this with 404. */
export class UnknownModelError extends Error {
  constructor(model: string, providers: readonly string[]) {
    super(`Unknown model "${model}". Use one of: ${["default", ...providers].join(", ")}. To choose an exact model, write provider/model, such as claude/sonnet.`);
    this.name = "UnknownModelError";
  }
}

/** `claude` is a provider with its usual model, `claude/sonnet` an exact one. */
function resolveModel(name: string, providers: readonly string[]): { provider?: string; model?: string } {
  if (DEFAULT_MODEL_NAMES.has(name)) return {};
  const slash = name.indexOf("/");
  const provider = slash === -1 ? name : name.slice(0, slash);
  if (!providers.includes(provider)) throw new UnknownModelError(name, providers);
  const model = slash === -1 ? "" : name.slice(slash + 1);
  return model === "" ? { provider } : { provider, model };
}

/** The text of a message. Its images and files go into `attachments`, and leave their name behind in the text. */
function textOf(message: Message, attachments: AttachmentInput[]): string {
  if (typeof message.content === "string") return message.content;
  return (message.content ?? [])
    .map((part) => {
      if (part.type === "text" && part.text !== undefined) return part.text;
      const attachment = toAttachment(part, attachments.length + 1);
      attachments.push(attachment);
      return `[Attached: "${attachment.name}"]`;
    })
    .join("\n");
}

function toAttachment(part: z.infer<typeof partSchema>, number: number): AttachmentInput {
  if (part.type === "image_url" && part.image_url !== undefined) {
    if (!part.image_url.url.startsWith("data:")) {
      throw new RunnerError("invalid_request", "hari-runner does not download images. Send the image itself, as a data URL.");
    }
    return { name: `image-${number}`, data: part.image_url.url };
  }
  if (part.type === "file") {
    if (part.file?.file_data === undefined) throw new RunnerError("invalid_request", "Send the file itself in file_data. Uploaded files (file_id) are not supported.");
    return { name: part.file.filename ?? `file-${number}`, data: part.file.file_data };
  }
  throw new RunnerError("invalid_request", `Only text, images and files are supported in messages, not "${part.type}".`);
}

/** One question goes over as it is. A longer chat goes over as JSON, so no message can pass for another. */
function toPrompt(messages: { role: string; content: string }[]): string {
  const [first] = messages;
  if (first === undefined) throw new RunnerError("invalid_request", "Add at least one user message.");
  if (messages.length === 1 && first.role === "user") return first.content;
  return `Here is a chat so far, oldest message first. Write the assistant's next message, and nothing else.\n\n${JSON.stringify(messages, null, 1)}`;
}

function toSchema(format: ChatRequest["response_format"]): Record<string, unknown> | undefined {
  if (format?.type === "json_object") return { type: "object" };
  return format?.type === "json_schema" ? format.json_schema.schema : undefined;
}

/** Translate an OpenAI chat request into a normal hari-runner request. */
export function toGenerateRequest(chat: ChatRequest, providers: readonly string[]): GenerateRequest {
  const offersTools = [...(chat.tools ?? []), ...(chat.functions ?? [])].length > 0 && chat.tool_choice !== "none";
  if (offersTools || chat.messages.some((message) => message.role === "tool" || message.role === "function" || message.tool_calls?.length)) {
    throw new RunnerError("invalid_request", "Your app's own tools (function calling) are not supported. Use agentFolder to let the AI work with its built-in tools.");
  }
  if ((chat.n ?? 1) !== 1) throw new RunnerError("invalid_request", "Only one answer per request is supported (n: 1).");

  const isSystem = (message: Message): boolean => message.role === "system" || message.role === "developer";
  const attachments: AttachmentInput[] = [];
  const read = (message: Message): string => textOf(message, attachments);
  const system = chat.messages.filter(isSystem).map(read).join("\n\n").trim();
  const talk = chat.messages.filter((message) => !isSystem(message));
  const strange = talk.find((message) => message.role !== "user" && message.role !== "assistant");
  if (strange !== undefined) throw new RunnerError("invalid_request", `Unknown message role "${strange.role}".`);
  const schema = toSchema(chat.response_format);

  const parsed = generateRequestSchema.safeParse({
    ...resolveModel(chat.model, providers),
    prompt: toPrompt(talk.map((message) => ({ role: message.role, content: read(message) }))),
    ...(attachments.length === 0 ? {} : { attachments }),
    ...(system === "" ? {} : { system }),
    ...(schema === undefined ? {} : { schema }),
    ...(chat.fallback === undefined ? {} : { fallback: chat.fallback }),
    ...(chat.agentFolder === undefined ? {} : { agentFolder: chat.agentFolder }),
    ...(chat.reasoning_effort === undefined || chat.reasoning_effort === null ? {} : { effort: chat.reasoning_effort }),
    ...(chat.timeoutSeconds === undefined ? {} : { timeoutSeconds: chat.timeoutSeconds }),
  });
  if (!parsed.success) throw new RunnerError("invalid_request", describeIssues(parsed.error));
  return parsed.data;
}
