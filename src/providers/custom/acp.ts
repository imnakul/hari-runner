import type { AcpProviderConfig } from "../../config.js";
import { RunnerError } from "../../errors.js";
import { runAcpPrompt } from "../acp/run.js";
import { findExecutable } from "../process.js";
import type { LoginCommand, Provider, ProviderCheck, ProviderOutput, ProviderRequest, StepListener } from "../types.js";

/** Any coding agent that speaks ACP (Agent Client Protocol), added in the config. */
export class AcpProvider implements Provider {
  readonly id: string;
  readonly label: string;
  readonly supportsAgent = true;
  readonly files = { images: true, pdfs: false };
  readonly model: string | undefined;
  private readonly config: AcpProviderConfig;

  constructor(id: string, config: AcpProviderConfig) {
    this.id = id;
    this.label = config.label ?? id;
    this.model = config.model;
    this.config = config;
  }

  check(): Promise<ProviderCheck> {
    const base = { id: this.id, label: this.label, auth: "own" as const, agent: this.supportsAgent, warnings: [] };
    if (this.findProgram() === undefined) {
      return Promise.resolve({ ...base, installed: false, login: "unknown", help: this.installHelp() });
    }
    // ACP has no way to ask about sign-in without starting a chat.
    return Promise.resolve({ ...base, installed: true, login: "unknown", help: "Sign in with its own program, then run `hari-runner doctor --test`." });
  }

  async generate(request: ProviderRequest, signal: AbortSignal, onStep: StepListener): Promise<ProviderOutput> {
    const file = this.findProgram();
    if (file === undefined) throw new RunnerError("not_installed", this.installHelp(), { provider: this.id });
    const model = request.model ?? this.model;
    return runAcpPrompt(
      { provider: this.id, argv: [file, ...this.config.command.slice(1)], blockedVariables: [] },
      { ...request, ...(model === undefined ? {} : { model }) },
      signal,
      onStep,
    );
  }

  /** Every agent has its own way to sign in, which the user does in their terminal. */
  loginCommand(): LoginCommand | undefined {
    return undefined;
  }

  private findProgram(): string | undefined {
    const [name = ""] = this.config.command;
    // A full path is used as it is. A name is searched for, as in a terminal.
    return /[\\/]/.test(name) ? findExecutable([], name) : findExecutable([name]);
  }

  private installHelp(): string {
    return `\`${this.config.command[0] ?? ""}\` was not found. Install ${this.label} and sign in to it first.`;
  }
}
