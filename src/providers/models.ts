import { z } from "zod";
import { effortSchema, modelNameSchema, type ModelOption } from "../schemas.js";

/** Keeps only names that can be sent back as a model. */
const option = (id: string, label: string): ModelOption[] => (modelNameSchema.safeParse(id).success ? [{ id, label, efforts: [] }] : []);

const codexModelsSchema = z.object({
  models: z.array(
    z.object({
      slug: modelNameSchema,
      display_name: z.string().min(1).optional(),
      visibility: z.string().optional(),
      supported_reasoning_levels: z.array(z.object({ effort: effortSchema })).default([]),
    }),
  ),
});

/** Reads `codex debug models`, one large JSON object. Models that Codex itself hides stay hidden. */
export function readCodexModels(output: string): ModelOption[] {
  let data: unknown;
  try {
    data = JSON.parse(output);
  } catch {
    return [];
  }
  const parsed = codexModelsSchema.safeParse(data);
  if (!parsed.success) return [];
  return parsed.data.models
    .filter((model) => model.visibility === "list")
    .map((model) => ({ id: model.slug, label: model.display_name ?? model.slug, efforts: model.supported_reasoning_levels.map((level) => level.effort) }));
}

const claudeReplySchema = z.object({
  type: z.literal("control_response"),
  response: z.object({
    response: z.object({
      models: z.array(
        z.object({
          value: z.string(),
          resolvedModel: z.string().optional(),
          displayName: z.string().min(1),
          supportsEffort: z.boolean().default(false),
          supportedEffortLevels: z.array(z.string()).default([]),
        }),
      ),
    }),
  }),
});

/**
 * Reads what Claude Code answers when a program connects to it. That answer also holds account details, which are dropped here.
 * `default` is not a model of its own: it marks the one used when none is named.
 */
export function readClaudeModels(output: string): ModelOption[] {
  for (const line of output.split(/\r?\n/)) {
    if (!line.includes('"control_response"')) continue;
    let data: unknown;
    try {
      data = JSON.parse(line);
    } catch {
      continue;
    }
    const parsed = claudeReplySchema.safeParse(data);
    if (!parsed.success) continue;
    const { models } = parsed.data.response.response;
    const standard = models.find(({ value }) => value === "default")?.resolvedModel;
    const usual = models.find(({ value, resolvedModel }) => value !== "default" && standard !== undefined && resolvedModel === standard)?.value;
    return models
      .filter(({ value }) => value !== "default" && modelNameSchema.safeParse(value).success)
      .map(({ value, displayName, supportsEffort, supportedEffortLevels }) => ({
        id: value,
        label: displayName,
        efforts: supportsEffort ? supportedEffortLevels : [],
        ...(value === usual ? { usual: true as const } : {}),
      }));
  }
  return [];
}

/**
 * Reads `agy models`: a name, a tab and a label on each line. It lists each model once for every effort, as
 * `some-model-high`. hari-runner reaches Antigravity another way, which knows only `some-model`.
 */
export function readAntigravityModels(output: string): ModelOption[] {
  const models = new Map<string, ModelOption>();
  for (const line of output.split(/\r?\n/)) {
    const [name = "", label = ""] = line.split("\t");
    if (label.trim() === "") continue;
    const id = name.trim().replace(/-(?:minimal|low|medium|high|xhigh|max)$/, "");
    models.set(id, { id, label: label.trim().replace(/\s*\([^()]*\)$/, ""), efforts: [] });
  }
  return [...models.values()];
}

/** Reads `opencode models`: one `service/model` on each line. */
export function readOpenCodeModels(output: string): ModelOption[] {
  return output.split(/\r?\n/).flatMap((line) => (/^\S+\/\S+$/.test(line.trim()) ? option(line.trim(), line.trim()) : []));
}

/**
 * Reads `commandcode --list-models`: a name, spaces and a description on each line, between headings.
 * Its "Decision models" come last and are left out, as they answer with numbers instead of text.
 * Most names are `maker/model`, but some are just `model`. Free ones end in `:free` or say so first in the description.
 */
export function readCommandCodeModels(output: string): ModelOption[] {
  const [chat = ""] = output.split(/^Decision models\b/m);
  return chat.split(/\r?\n/).flatMap((line) => {
    const [, id, description] = /^\s*(\S*[^\s:])(?:\s{2,}(\S.*))?$/.exec(line) ?? [];
    // One word on its own is a heading.
    if (id === undefined || (description === undefined && !id.includes("/"))) return [];
    const isFree = id.endsWith(":free") || /^FREE\b/.test(description ?? "");
    return option(id, id.replace(/:free$/, "")).map((model) => (isFree ? { ...model, free: true as const } : model));
  });
}
