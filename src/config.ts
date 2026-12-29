import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { errorMessage } from "./errors.js";
import { ensurePrivateFolder, readIfExists, writePrivateFile } from "./files.js";
import { describeIssues, effortSchema, modelNameSchema, providerIdSchema } from "./schemas.js";
import { toOrigin } from "./server/origins.js";

const providerConfigSchema = z.strictObject({
  enabled: z.boolean().default(true),
  /** `plan` uses your own sign-in. `api-key` uses the provider's key from the environment. */
  auth: z.enum(["plan", "api-key"]).default("plan"),
  /** Full path to the provider's program, if the runner cannot find it. */
  path: z.string().min(1).optional(),
  /** Default model for this provider. */
  model: modelNameSchema.optional(),
  /** How hard it thinks by default. Only Claude, Codex and Command Code take it. */
  effort: effortSchema.optional(),
});

export type ProviderConfig = z.infer<typeof providerConfigSchema>;

const LOCAL_ADDRESS = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/;

const openAiProviderSchema = z
  .strictObject({
    type: z.literal("openai"),
    enabled: z.boolean().default(true),
    label: z.string().min(1).max(60).optional(),
    /** Address of the API, up to and including `/v1`. */
    baseUrl: z.url({ protocol: /^https?$/ }),
    needsKey: z.boolean().default(true),
    /** Environment variable that holds the key, if you do not want to save it with `hari-runner login`. */
    keyVariable: z.string().regex(/^[A-Za-z_]\w*$/).optional(),
    model: modelNameSchema.optional(),
  })
  .refine((entry) => !entry.needsKey || entry.baseUrl.startsWith("https://") || LOCAL_ADDRESS.test(entry.baseUrl), {
    path: ["baseUrl"],
    error: "must start with https://, so that nobody on the network can read your key",
  });

export type OpenAiProviderConfig = z.infer<typeof openAiProviderSchema>;

const acpProviderSchema = z.strictObject({
  type: z.literal("acp"),
  enabled: z.boolean().default(true),
  label: z.string().min(1).max(60).optional(),
  /** Program and arguments that start the agent as an ACP server. */
  command: z.array(z.string().min(1)).min(1),
  model: modelNameSchema.optional(),
});

export type AcpProviderConfig = z.infer<typeof acpProviderSchema>;

/** One more Claude account, with its own sign-in. */
const claudeAccountSchema = z.strictObject({
  type: z.literal("claude"),
  enabled: z.boolean().default(true),
  label: z.string().min(1).max(60).optional(),
  model: modelNameSchema.optional(),
  effort: effortSchema.optional(),
});

export type ClaudeAccountConfig = z.infer<typeof claudeAccountSchema>;

/**
 * A provider the user added. `openai` is any service with an OpenAI-style API, `acp` any coding agent
 * that speaks ACP, and `claude` one more Claude account.
 */
const customProviderSchema = z.discriminatedUnion("type", [openAiProviderSchema, acpProviderSchema, claudeAccountSchema]);

export type CustomProviderConfig = z.infer<typeof customProviderSchema>;

/** `prefault` fills in the defaults inside when the whole entry is missing, as in an older config file. */
const builtIn = providerConfigSchema.prefault({});

export const BUILT_IN_PROVIDERS = { claude: builtIn, codex: builtIn, antigravity: builtIn, opencode: builtIn, "command-code": builtIn } as const;

const providersSchema = z
  .object(BUILT_IN_PROVIDERS)
  .catchall(customProviderSchema)
  .refine((providers) => Object.keys(providers).every((id) => providerIdSchema.safeParse(id).success), "a provider's name may use a-z, 0-9 and -, and must start with a letter");

export const configSchema = z.strictObject({
  port: z.number().int().min(1024).max(65_535).default(4777),
  defaultProvider: providerIdSchema.default("claude"),
  /** Used when a request does not list its own fallback. Empty means never switch. */
  fallback: z.array(providerIdSchema).default([]),
  /** Web pages and browser extensions allowed to call the runner, such as `http://localhost:3000` or `chrome-extension://<id>`. */
  allowedOrigins: z
    .array(z.string().refine((address) => toOrigin(address) !== undefined, "must look like http://localhost:3000 or chrome-extension://<id>"))
    .default([]),
  /** Jobs at once across all providers. Each provider always runs one at a time. */
  maxConcurrent: z.number().int().min(1).max(3).default(2),
  /** Finished jobs are deleted after this many days. */
  keepJobsForDays: z.number().int().min(1).max(3650).default(30),
  /** Folders where a full agent may work. Empty means that agent mode is off. */
  agentFolders: z.array(z.string().refine((folder) => path.isAbsolute(folder), "must be a full path")).default([]),
  providers: providersSchema.prefault({}),
});

export type RunnerConfig = z.infer<typeof configSchema>;

export type RunnerPaths = { home: string; config: string; token: string; database: string };

/** `HARI_RUNNER_HOME` moves everything, which is also how the tests stay isolated. */
export function runnerPaths(home = process.env["HARI_RUNNER_HOME"]): RunnerPaths {
  const root = path.resolve(home ?? path.join(homedir(), ".hari-runner"));
  return {
    home: root,
    config: path.join(root, "config.json"),
    token: path.join(root, "token"),
    database: path.join(root, "jobs.db"),
  };
}

export function loadConfig(paths: RunnerPaths): RunnerConfig {
  const raw = readIfExists(paths.config);
  if (raw === undefined) return configSchema.parse({});
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${paths.config} is not valid JSON: ${errorMessage(error)}`, { cause: error });
  }
  const parsed = configSchema.safeParse(data);
  if (!parsed.success) throw new Error(`${paths.config} has a problem: ${describeIssues(parsed.error)}`);
  return parsed.data;
}

/** Save a changed config, after checking that it can be read back. */
export function saveConfig(paths: RunnerPaths, config: Record<string, unknown>): void {
  const parsed = configSchema.safeParse(config);
  if (!parsed.success) throw new Error(describeIssues(parsed.error));
  writePrivateFile(paths.config, `${JSON.stringify(parsed.data, null, 2)}\n`);
}

/** Create the config and token on first run. Existing files are never overwritten. */
export function initialise(paths: RunnerPaths): { config: RunnerConfig; token: string; created: boolean } {
  ensurePrivateFolder(paths.home);
  const created = readIfExists(paths.config) === undefined;
  if (created) saveConfig(paths, configSchema.parse({}));
  let token = readIfExists(paths.token)?.trim();
  if (!token) {
    token = randomBytes(32).toString("base64url");
    writePrivateFile(paths.token, `${token}\n`);
  }
  return { config: loadConfig(paths), token, created };
}
