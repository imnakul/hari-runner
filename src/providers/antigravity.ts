import path from "node:path";
import type { ProviderConfig } from "../config.js";
import { RunnerError } from "../errors.js";
import { runAcpPrompt } from "./acp/run.js";
import { environmentWithout, findExecutable, presentVariables, queryProgram, versionIn, type QueryResult } from "./process.js";
import type { LoginCommand, Provider, ProviderCheck, ProviderOutput, ProviderRequest, StepListener } from "./types.js";
import type { ModelOption } from "../schemas.js";
import { readAntigravityModels } from "./models.js";

const CHECK_TIMEOUT_MS = 30_000;
const PROGRAM_NAMES = ["agy", "antigravity"] as const;
/** Any of these would move the bill from the Google AI plan to an API or cloud project. */
const PLAN_BLOCKED_VARIABLES = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
] as const;
const INSTALL_HELP =
  "Install the Antigravity CLI (version 1.6 or newer) from https://antigravity.google, then run `hari-runner login antigravity`.";

/** Runs Google's own installed Antigravity CLI through its built-in ACP server. */
export class AntigravityProvider implements Provider {
  readonly id = "antigravity";
  readonly label = "Antigravity";
  readonly supportsAgent = true;
  readonly files = { images: true, pdfs: false };
  readonly model: string | undefined;
  private readonly config: ProviderConfig;
  private readonly apiKeyHome: string;

  /** `home` is the runner's own data folder. */
  constructor(config: ProviderConfig, home: string) {
    this.config = config;
    this.model = config.model;
    this.apiKeyHome = path.join(home, "antigravity-api-key");
  }

  async check(): Promise<ProviderCheck> {
    const base = { id: this.id, label: this.label, auth: this.config.auth, agent: this.supportsAgent };
    const file = this.findBinary();
    if (file === undefined) return { ...base, installed: false, login: "unknown", help: INSTALL_HELP, warnings: [] };
    const version = await this.query(file, ["--version"]);
    const shared = { ...base, installed: true, ...versionIn(version.output) };

    if (this.config.auth === "api-key") {
      const hasKey = presentVariables(["GEMINI_API_KEY"]).length > 0;
      return {
        ...shared,
        login: hasKey ? "signed-in" : "signed-out",
        ...(hasKey ? {} : { help: "Set GEMINI_API_KEY, then restart the runner." }),
        warnings: [],
      };
    }
    // Listing models needs a login but uses none of the plan.
    const models = await this.query(file, ["models"]);
    const signedOut = /sign in|log in/i.test(models.output);
    const ignored = presentVariables(PLAN_BLOCKED_VARIABLES);
    return {
      ...shared,
      login: models.exitCode === 0 ? "signed-in" : signedOut ? "signed-out" : "unknown",
      ...(signedOut && models.exitCode !== 0 ? { help: "Run `hari-runner login antigravity`." } : {}),
      warnings:
        ignored.length > 0
          ? [`${ignored.join(", ")} is set on this computer. The runner ignores it and uses your Google AI plan.`]
          : [],
    };
  }

  async generate(request: ProviderRequest, signal: AbortSignal, onStep: StepListener): Promise<ProviderOutput> {
    const file = this.findBinary();
    if (file === undefined) throw new RunnerError("not_installed", `Antigravity was not found. ${INSTALL_HELP}`, { provider: this.id });
    const usesKey = this.config.auth === "api-key";
    if (usesKey) {
      const key = process.env["GEMINI_API_KEY"];
      if (!key) throw new RunnerError("login_required", "GEMINI_API_KEY is not set.", { provider: this.id });
      // acpx only picks an API-key login when it finds the key under this name.
      process.env["ACPX_AUTH_GEMINI_API_KEY"] = key;
    }
    const model = request.model ?? this.model;
    return runAcpPrompt(
      {
        provider: this.id,
        argv: [
          file,
          "acp",
          "--process-per-session",
          ...(request.agentFolder === undefined ? ["--sandbox", "--include-default-customizations=false"] : []),
          // Key mode gets its own folder, so it cannot replace the saved Google login.
          ...(usesKey ? ["--gemini-dir", this.apiKeyHome] : []),
        ],
        blockedVariables: usesKey ? [] : PLAN_BLOCKED_VARIABLES,
      },
      { ...request, ...(model === undefined ? {} : { model }) },
      signal,
      onStep,
    );
  }

  loginCommand(): LoginCommand | undefined {
    const file = this.findBinary();
    return file === undefined ? undefined : { file, args: ["login"], env: environmentWithout(PLAN_BLOCKED_VARIABLES) };
  }

  async listModels(): Promise<ModelOption[]> {
    const file = this.findBinary();
    return file === undefined ? [] : readAntigravityModels((await this.query(file, ["models"])).stdout);
  }

  private findBinary(): string | undefined {
    return findExecutable(PROGRAM_NAMES, this.config.path);
  }

  private query(file: string, args: string[]): Promise<QueryResult> {
    return queryProgram(file, args, environmentWithout(PLAN_BLOCKED_VARIABLES), { timeoutMs: CHECK_TIMEOUT_MS });
  }
}
