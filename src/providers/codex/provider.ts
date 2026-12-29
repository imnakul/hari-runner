import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { ProviderConfig } from "../../config.js";
import { RunnerError } from "../../errors.js";
import {
  createWorkFolder,
  environmentWithout,
  findExecutable,
  presentVariables,
  queryProgram,
  runWithReader,
  versionIn,
  type QueryResult,
} from "../process.js";
import { composePrompt } from "../prompt.js";
import type { LoginCommand, Provider, ProviderCheck, ProviderOutput, ProviderRequest, StepListener } from "../types.js";
import { CodexOutputReader } from "./protocol.js";
import type { ModelOption } from "../../schemas.js";
import { readCodexModels } from "../models.js";

const API_KEY_VARIABLES = ["CODEX_API_KEY", "OPENAI_API_KEY"] as const;
const PLAN_BLOCKED_VARIABLES = [...API_KEY_VARIABLES, "CODEX_ACCESS_TOKEN", "OPENAI_BASE_URL"] as const;
const INSTALL_HELP = "Install Codex with `npm install -g @openai/codex`, then run `hari-runner login codex`.";

/** Codex features that could touch the computer or the web, or use the plan for extra work. */
const DISABLED_FEATURES = [
  "apps",
  "browser_use",
  "code_mode_host",
  "computer_use",
  "goals",
  "hooks",
  "image_generation",
  "multi_agent",
  "plugins",
  "shell_tool",
  "sleep_tool",
  "tool_suggest",
  "unified_exec",
  "view_image",
] as const;

/** `--image` takes every value up to the next option, so it must not stand last. */
const imageArgs = (images: readonly string[]): string[] => images.flatMap((file) => ["--image", file]);

/**
 * Arguments for one text-only answer.
 *
 * This uses Codex's own `exec` mode and not its ACP adapter. The adapter asks a second model to
 * name every chat, and that request keeps shell access whatever the config says. `exec` can also
 * ignore the user's config and MCP servers, and it leaves nothing in the user's Codex history.
 * `test/codex.test.ts` attacks the real Codex to check the lock.
 */
export function buildCodexArgs(model?: string, images: readonly string[] = [], effort?: string): string[] {
  return [
    "exec",
    ...imageArgs(images),
    "--json",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "--skip-git-repo-check",
    "--sandbox", "read-only",
    "--no-subagents",
    "--web-search", "disabled",
    ...DISABLED_FEATURES.flatMap((feature) => ["--disable", feature]),
    "--config", 'approval_policy="never"',
    "--config", "project_doc_max_bytes=0",
    ...(model === undefined ? [] : ["--model", model]),
    ...(effort === undefined ? [] : ["--effort", effort]),
    // Read the prompt from stdin.
    "-",
  ];
}

/**
 * Arguments for full agent mode. Nobody is there to answer permission questions, so all are allowed.
 * The user's own config and MCP servers apply, but requests always go to OpenAI, so to the chosen plan or key.
 */
export function buildCodexAgentArgs(model?: string, images: readonly string[] = [], effort?: string): string[] {
  return [
    "exec",
    ...imageArgs(images),
    "--json",
    "--ephemeral",
    "--skip-git-repo-check",
    "--dangerously-bypass-approvals-and-sandbox",
    "--config", 'model_provider="openai"',
    ...(model === undefined ? [] : ["--model", model]),
    ...(effort === undefined ? [] : ["--effort", effort]),
    "-",
  ];
}

type Command = { file: string; args: string[] };

/** Runs OpenAI's official Codex CLI. */
export class CodexProvider implements Provider {
  readonly id = "codex";
  readonly label = "Codex";
  readonly supportsAgent = true;
  readonly files = { images: true, pdfs: false };
  readonly takesEffort = true;
  readonly model: string | undefined;
  readonly effort: string | undefined;
  private readonly config: ProviderConfig;
  private readonly apiKeyHome: string;

  /** `home` is the runner's own data folder. */
  constructor(config: ProviderConfig, home: string) {
    this.config = config;
    this.model = config.model;
    this.effort = config.effort;
    // Key mode gets its own Codex folder, so it can neither use nor replace the saved ChatGPT login.
    this.apiKeyHome = path.join(home, "codex-api-key");
  }

  async check(): Promise<ProviderCheck> {
    const base = { id: this.id, label: this.label, auth: this.config.auth, agent: this.supportsAgent };
    const codex = this.findCodex();
    if (codex === undefined) return { ...base, installed: false, login: "unknown", help: INSTALL_HELP, warnings: [] };
    const [version, login] = await Promise.all([this.query(codex, ["--version"]), this.query(codex, ["login", "status"])]);
    const shared = { ...base, installed: true, ...versionIn(version.output) };

    if (this.config.auth === "api-key") {
      const hasKey = presentVariables(API_KEY_VARIABLES).length > 0;
      return {
        ...shared,
        login: hasKey ? "signed-in" : "signed-out",
        ...(hasKey ? {} : { help: "Set OPENAI_API_KEY, then restart the runner." }),
        warnings: [],
      };
    }
    const warnings: string[] = [];
    const ignored = presentVariables(PLAN_BLOCKED_VARIABLES);
    if (ignored.length > 0) warnings.push(`${ignored.join(", ")} is set on this computer. The runner ignores it and uses your ChatGPT plan.`);
    if (usesApiKey(login)) warnings.push("Codex is signed in with an API key, not a ChatGPT plan. Run `hari-runner login codex` to switch.");
    const signedIn = login.exitCode === 0;
    return {
      ...shared,
      login: login.exitCode === null ? "unknown" : signedIn ? "signed-in" : "signed-out",
      ...(signedIn ? {} : { help: "Run `hari-runner login codex`." }),
      warnings,
    };
  }

  async generate(request: ProviderRequest, signal: AbortSignal, onStep: StepListener): Promise<ProviderOutput> {
    const codex = this.findCodex();
    if (codex === undefined) throw new RunnerError("not_installed", `Codex was not found. ${INSTALL_HELP}`, { provider: this.id });
    if (this.config.auth === "plan") await this.assertPlanLogin(codex);
    signal.throwIfAborted();

    const model = request.model ?? this.model;
    const effort = request.effort ?? this.effort;
    const isAgent = request.agentFolder !== undefined;
    const folder = createWorkFolder();
    try {
      const images = folder.addFiles(request.files ?? []);
      const output = await runWithReader(
        {
          file: codex.file,
          args: [...codex.args, ...(isAgent ? buildCodexAgentArgs(model, images, effort) : buildCodexArgs(model, images, effort))],
          env: this.environment(),
          cwd: request.agentFolder ?? folder.dir,
          stdin: composePrompt(request),
          signal,
        },
        new CodexOutputReader(isAgent ? onStep : undefined),
      );
      return model === undefined ? output : { ...output, model };
    } finally {
      folder.remove();
    }
  }

  loginCommand(): LoginCommand | undefined {
    const codex = this.findCodex();
    if (codex === undefined) return undefined;
    return { file: codex.file, args: [...codex.args, "login"], env: environmentWithout(PLAN_BLOCKED_VARIABLES) };
  }

  async listModels(): Promise<ModelOption[]> {
    const codex = this.findCodex();
    return codex === undefined ? [] : readCodexModels((await this.query(codex, ["debug", "models"])).stdout);
  }

  /** A saved API-key login would be billed per use, so stop before sending anything. */
  private async assertPlanLogin(codex: Command): Promise<void> {
    const status = await this.query(codex, ["login", "status"]);
    if (status.exitCode === 1) throw new RunnerError("login_required", "Codex is not signed in.", { provider: this.id });
    if (usesApiKey(status)) {
      throw new RunnerError(
        "billing_mismatch",
        "Codex would bill an API key instead of your ChatGPT plan, so the job was stopped. Run `hari-runner login codex`.",
        { provider: this.id },
      );
    }
  }

  private environment(): NodeJS.ProcessEnv {
    if (this.config.auth === "plan") return environmentWithout(PLAN_BLOCKED_VARIABLES);
    // Codex refuses to start when CODEX_HOME points to a missing folder.
    mkdirSync(this.apiKeyHome, { recursive: true, mode: 0o700 });
    const key = process.env["CODEX_API_KEY"] ?? process.env["OPENAI_API_KEY"];
    return { ...process.env, CODEX_HOME: this.apiKeyHome, ...(key === undefined ? {} : { CODEX_API_KEY: key }) };
  }

  /** The path from the config, then the version installed with hari-runner, then the user's own. */
  private findCodex(): Command | undefined {
    if (this.config.path === undefined) {
      try {
        const packageFile = createRequire(import.meta.url).resolve("@openai/codex/package.json");
        return { file: process.execPath, args: [path.join(path.dirname(packageFile), "bin", "codex.js")] };
      } catch {
        // Only a copy of the source code has it, for the tests. Fall through to the user's own.
      }
    }
    const file = findExecutable(["codex"], this.config.path);
    return file === undefined ? undefined : { file, args: [] };
  }

  private query(codex: Command, args: string[]): Promise<QueryResult> {
    return queryProgram(codex.file, [...codex.args, ...args], this.environment());
  }
}

function usesApiKey(status: QueryResult): boolean {
  return status.exitCode === 0 && /api key/i.test(status.output);
}
