import type { ProviderConfig } from "../../config.js";
import { RunnerError } from "../../errors.js";
import { createWorkFolder, credentialVariables, environmentWithout, findExecutable, queryProgram, runWithReader, versionIn } from "../process.js";
import { composePrompt } from "../prompt.js";
import type { LoginCommand, Provider, ProviderCheck, ProviderOutput, ProviderRequest, StepListener } from "../types.js";
import { OpenCodeOutputReader } from "./protocol.js";

const INSTALL_HELP = "Install OpenCode with `npm install -g opencode-ai`, then run `hari-runner login opencode`.";
const DELETE_TIMEOUT_MS = 10_000;
/** The name of the locked-down agent that text jobs run as. */
const TEXT_AGENT = "hari-runner";

const COMMON_CONFIG = { share: "disabled", autoupdate: false } as const;

/**
 * Extra OpenCode config for a text job. With `"*": "deny"`, OpenCode offers the model no tools at all.
 * The lock is on the agent as well, because that wins over anything in the user's own config.
 */
export const TEXT_CONFIG = {
  ...COMMON_CONFIG,
  permission: { "*": "deny" },
  agent: {
    [TEXT_AGENT]: {
      mode: "primary",
      prompt: "You are a writing assistant. Reply with only the requested text.",
      permission: { "*": "deny" },
    },
  },
} as const;

export function buildOpenCodeArgs(isAgent: boolean, model?: string): string[] {
  return [
    "run",
    "--format", "json",
    // The log is the only place where OpenCode reports a rate limit.
    "--print-logs",
    "--log-level", "ERROR",
    // Without a title, OpenCode asks the AI for one, which uses up the plan.
    "--title", "hari-runner",
    // An agent may do everything the user's own OpenCode config does not forbid.
    ...(isAgent ? ["--auto"] : ["--pure", "--agent", TEXT_AGENT]),
    ...(model === undefined ? [] : ["--model", model]),
  ];
}

/** Runs the user's own installed OpenCode, with whatever services they connected to it. */
export class OpenCodeProvider implements Provider {
  readonly id = "opencode";
  readonly label = "OpenCode";
  readonly supportsAgent = true;
  readonly model: string | undefined;
  private readonly config: ProviderConfig;

  constructor(config: ProviderConfig) {
    this.config = config;
    this.model = config.model;
  }

  async check(): Promise<ProviderCheck> {
    const base = { id: this.id, label: this.label, auth: this.config.auth === "plan" ? ("own" as const) : this.config.auth, agent: this.supportsAgent };
    const file = this.findBinary();
    if (file === undefined) return { ...base, installed: false, login: "unknown", help: INSTALL_HELP, warnings: [] };
    const env = this.environment();
    const [version, accounts, models] = await Promise.all([
      queryProgram(file, ["--version"], env),
      queryProgram(file, ["auth", "list"], env),
      queryProgram(file, ["models"], env),
    ]);
    // OpenCode has some free models that work without an account.
    const usable = models.exitCode === 0 && models.stdout.includes("/");
    const signedIn = /\b[1-9]\d* credentials?\b/.test(accounts.output);
    const warnings: string[] = [];
    if (usable && !signedIn && this.config.auth === "plan") {
      warnings.push("No account connected, so only OpenCode's free models work. Their makers may learn from your prompts.");
    }
    const ignored = this.ignoredVariables();
    if (ignored.length > 0) warnings.push(`OpenCode does not get these variables, so it cannot bill an account by surprise: ${ignored.join(", ")}.`);
    return {
      ...base,
      installed: true,
      ...versionIn(version.stdout),
      login: usable ? "signed-in" : models.exitCode === null ? "unknown" : "signed-out",
      ...(usable ? {} : { help: "Run `hari-runner login opencode`." }),
      warnings,
    };
  }

  async generate(request: ProviderRequest, signal: AbortSignal, onStep: StepListener): Promise<ProviderOutput> {
    const file = this.findBinary();
    if (file === undefined) throw new RunnerError("not_installed", `OpenCode was not found. ${INSTALL_HELP}`, { provider: this.id });
    const model = request.model ?? this.model;
    const isAgent = request.agentFolder !== undefined;
    const env = { ...this.environment(), OPENCODE_CONFIG_CONTENT: JSON.stringify(isAgent ? COMMON_CONFIG : TEXT_CONFIG) };
    const reader = new OpenCodeOutputReader(isAgent ? onStep : undefined);
    const folder = createWorkFolder();
    try {
      const output = await runWithReader(
        {
          file,
          args: buildOpenCodeArgs(isAgent, model),
          env,
          cwd: request.agentFolder ?? folder.dir,
          stdin: composePrompt(request),
          signal,
        },
        reader,
      );
      return model === undefined ? output : { ...output, model };
    } finally {
      // Text jobs leave nothing in the user's OpenCode history. Agent work stays, so it can be looked up.
      if (!isAgent && reader.sessionId !== undefined) {
        await queryProgram(file, ["session", "delete", reader.sessionId], env, DELETE_TIMEOUT_MS);
      }
      folder.remove();
    }
  }

  loginCommand(): LoginCommand | undefined {
    const file = this.findBinary();
    return file === undefined ? undefined : { file, args: ["auth", "login"], env: this.environment() };
  }

  private findBinary(): string | undefined {
    return findExecutable(["opencode"], this.config.path);
  }

  private ignoredVariables(): string[] {
    return this.config.auth === "api-key" ? [] : credentialVariables();
  }

  private environment(): NodeJS.ProcessEnv {
    return environmentWithout(this.ignoredVariables());
  }
}
