import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ProviderConfig } from "../../config.js";
import { RunnerError } from "../../errors.js";
import { createWorkFolder, environmentWithout, findExecutable, presentVariables, queryProgram, runWithReader, versionIn } from "../process.js";
import { composePrompt } from "../prompt.js";
import type { LoginCommand, Provider, ProviderCheck, ProviderOutput, ProviderRequest, StepListener } from "../types.js";
import { CommandCodeOutputReader } from "./protocol.js";
import type { ModelOption } from "../../schemas.js";
import { readCommandCodeModels } from "../models.js";

/** Never `cmd`, the short name on macOS and Linux: on Windows that is the system's own shell. */
const PROGRAM_NAMES = ["cmdc", "commandcode", "command-code"] as const;
const KEY_VARIABLES = ["COMMAND_CODE_API_KEY"] as const;
const INSTALL_HELP = "Install Command Code with `npm install -g command-code`, then run `hari-runner login command-code`.";

/** Blocks every tool. Command Code's rules say that a deny always wins, whatever else is allowed. */
const DENY_ALL_TOOLS = { permissions: { deny: ["*"] } };

/**
 * Arguments for one job. Based on MonoCode's Command Code provider (see NOTICE).
 * Without `--yolo`, Command Code itself refuses to change files or run commands.
 */
export function buildCommandCodeArgs(isAgent: boolean, model?: string, effort?: string): string[] {
  return [
    "-p",
    "--output-format", "json",
    "--skip-onboarding",
    "--no-auto-update",
    "--no-session",
    ...(isAgent ? ["--yolo", "--trust"] : ["--safe-mode", "--no-skills", "--no-plugins"]),
    ...(model === undefined ? [] : ["--model", model]),
    ...(effort === undefined ? [] : ["--effort", effort]),
  ];
}

/** Runs the user's own installed Command Code. */
export class CommandCodeProvider implements Provider {
  readonly id = "command-code";
  readonly label = "Command Code";
  readonly supportsAgent = true;
  readonly files = { images: false, pdfs: false };
  readonly takesEffort = true;
  readonly model: string | undefined;
  readonly effort: string | undefined;
  private readonly config: ProviderConfig;

  constructor(config: ProviderConfig) {
    this.config = config;
    this.model = config.model;
    this.effort = config.effort;
  }

  async check(): Promise<ProviderCheck> {
    const base = { id: this.id, label: this.label, auth: this.config.auth, agent: this.supportsAgent };
    const file = this.findBinary();
    if (file === undefined) return { ...base, installed: false, login: "unknown", help: INSTALL_HELP, warnings: [] };
    const env = this.environment();
    // The status also names the account, which is dropped here.
    const [version, status] = await Promise.all([queryProgram(file, ["--version"], env), queryProgram(file, ["status"], env)]);
    const signedOut = /not authenticated/i.test(status.output);
    const ignored = this.config.auth === "plan" ? presentVariables(KEY_VARIABLES) : [];
    const signOutHelp = this.config.auth === "plan" ? "Run `hari-runner login command-code`." : "Set COMMAND_CODE_API_KEY, then restart the runner.";
    return {
      ...base,
      installed: true,
      ...versionIn(version.output),
      login: signedOut ? "signed-out" : status.exitCode === 0 ? "signed-in" : "unknown",
      ...(signedOut ? { help: signOutHelp } : {}),
      warnings: ignored.length > 0 ? [`${ignored.join(", ")} is set on this computer. The runner ignores it and uses your own sign-in.`] : [],
    };
  }

  async generate(request: ProviderRequest, signal: AbortSignal, onStep: StepListener): Promise<ProviderOutput> {
    const file = this.findBinary();
    if (file === undefined) throw new RunnerError("not_installed", `Command Code was not found. ${INSTALL_HELP}`, { provider: this.id });
    const model = request.model ?? this.model;
    const isAgent = request.agentFolder !== undefined;
    const folder = createWorkFolder();
    try {
      const settings = path.join(folder.dir, ".commandcode");
      mkdirSync(settings);
      writeFileSync(path.join(settings, "settings.json"), JSON.stringify(DENY_ALL_TOOLS));
      const output = await runWithReader(
        {
          file,
          args: buildCommandCodeArgs(isAgent, model, request.effort ?? this.effort),
          env: this.environment(),
          cwd: request.agentFolder ?? folder.dir,
          stdin: composePrompt(request),
          signal,
        },
        new CommandCodeOutputReader(isAgent ? onStep : undefined),
      );
      return model === undefined ? output : { ...output, model };
    } finally {
      folder.remove();
    }
  }

  loginCommand(): LoginCommand | undefined {
    const file = this.findBinary();
    return file === undefined ? undefined : { file, args: ["login"], env: this.environment() };
  }

  async listModels(): Promise<ModelOption[]> {
    const file = this.findBinary();
    return file === undefined ? [] : readCommandCodeModels((await queryProgram(file, ["--list-models"], this.environment())).stdout);
  }

  private findBinary(): string | undefined {
    return findExecutable(PROGRAM_NAMES, this.config.path);
  }

  private environment(): NodeJS.ProcessEnv {
    return this.config.auth === "plan" ? environmentWithout(KEY_VARIABLES) : process.env;
  }
}
