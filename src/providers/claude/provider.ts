import { writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { ProviderConfig } from "../../config.js";
import type { ModelOption } from "../../schemas.js";
import { RunnerError } from "../../errors.js";
import { createWorkFolder, findExecutable, presentVariables, queryProgram, runWithReader, versionIn } from "../process.js";
import { readClaudeModels } from "../models.js";
import { describeSchema } from "../prompt.js";
import type { LoginCommand, Provider, ProviderCheck, ProviderOutput, ProviderRequest, StepListener, TextListener } from "../types.js";
import { buildClaudeAgentArgs, buildClaudeArgs, claudeInput, CLAUDE_HELLO, CLAUDE_BILLING_VARIABLES, claudeEnvironment } from "./args.js";
import { ClaudeOutputReader } from "./protocol.js";

const DEFAULT_SYSTEM_PROMPT = "You are a writing assistant. Reply with only the requested text.";
const INSTALL_HELP = "Install Claude Code from https://claude.com/product/claude-code, then run `hari-runner login claude`.";

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** For when Claude Code doesn't list its models. These short names always mean the newest model of each kind. */
const SHORT_NAMES: readonly ModelOption[] = [
  { id: "fable", label: "Fable", efforts: EFFORTS },
  { id: "opus", label: "Opus", efforts: EFFORTS },
  { id: "sonnet", label: "Sonnet", efforts: EFFORTS },
  { id: "haiku", label: "Haiku", efforts: EFFORTS },
];

/** One more account next to the usual one. `folder` keeps its sign-in, which only Claude Code reads. */
export type ClaudeAccount = { id: string; label: string; folder: string };

/** Only these two fields are kept. The command may also print account details, which are dropped here. */
const authStatusSchema = z.object({ loggedIn: z.boolean(), authMethod: z.string().optional() });

/** Runs the user's own installed Claude Code. */
export class ClaudeProvider implements Provider {
  readonly id: string;
  readonly label: string;
  readonly supportsAgent = true;
  readonly takesEffort = true;
  readonly files = { images: true, pdfs: true };
  readonly model: string | undefined;
  readonly effort: string | undefined;
  private readonly config: ProviderConfig;
  private readonly folder: string | undefined;

  constructor(config: ProviderConfig, account?: ClaudeAccount) {
    this.id = account?.id ?? "claude";
    this.label = account?.label ?? "Claude";
    this.folder = account?.folder;
    this.config = config;
    this.model = config.model;
    this.effort = config.effort;
  }

  async listModels(): Promise<ModelOption[]> {
    const file = this.findBinary();
    if (file === undefined) return [...SHORT_NAMES];
    const { stdout } = await queryProgram(file, CLAUDE_HELLO.args, this.environment(), { stdin: CLAUDE_HELLO.stdin });
    const models = readClaudeModels(stdout);
    return models.length > 0 ? models : [...SHORT_NAMES];
  }

  async check(): Promise<ProviderCheck> {
    const base = { id: this.id, label: this.label, auth: this.config.auth, agent: this.supportsAgent };
    const file = this.findBinary();
    if (file === undefined) {
      return { ...base, installed: false, login: "unknown", help: INSTALL_HELP, warnings: [] };
    }
    const [version, status] = await Promise.all([this.query(file, ["--version"]), this.query(file, ["auth", "status"])]);
    const auth = parseAuthStatus(status);
    const login = auth === undefined ? "unknown" : auth.loggedIn ? "signed-in" : "signed-out";
    const warnings: string[] = [];
    if (this.config.auth === "plan") {
      const ignored = presentVariables(CLAUDE_BILLING_VARIABLES);
      if (ignored.length > 0) warnings.push(`${ignored.join(", ")} is set on this computer. The runner ignores it and uses your Claude plan.`);
      if (auth?.authMethod === "api_key") warnings.push("Claude Code is signed in with an API key, not a plan. Jobs will be stopped so they are not billed to the key.");
    } else if (presentVariables(["ANTHROPIC_API_KEY"]).length === 0) {
      warnings.push('Claude is set to "api-key", but ANTHROPIC_API_KEY is not set.');
    }
    return {
      ...base,
      installed: true,
      login,
      ...versionIn(version),
      ...(login === "signed-out" ? { help: `Run \`hari-runner login ${this.id}\`.` } : {}),
      warnings,
    };
  }

  async generate(request: ProviderRequest, signal: AbortSignal, onStep: StepListener, onText?: TextListener): Promise<ProviderOutput> {
    const file = this.findBinary();
    if (file === undefined) throw new RunnerError("not_installed", `Claude Code was not found. ${INSTALL_HELP}`, { provider: this.id });

    const { prompt, schema, agentFolder, ...rest } = request;
    // Windows reads special characters such as & again inside npm's claude.cmd, so the schema
    // travels in the prompt there. Everything else passed as an argument is plain text.
    const schemaInPrompt = schema !== undefined && /\.cmd$/i.test(file);
    const folder = createWorkFolder();
    try {
      const systemPromptFile = path.join(folder.dir, "system.txt");
      const emptyFolder = path.join(folder.dir, "work");
      writeFileSync(systemPromptFile, request.system ?? DEFAULT_SYSTEM_PROMPT, { mode: 0o600 });
      await mkdir(emptyFolder);
      const model = request.model ?? this.model;
      const effort = request.effort ?? this.effort;
      const asked: ProviderRequest = {
        prompt,
        ...rest,
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
        ...(schema === undefined || schemaInPrompt ? {} : { schema }),
      };
      const isAgent = agentFolder !== undefined;
      return await runWithReader(
        {
          file,
          args: isAgent
            ? buildClaudeAgentArgs(asked, request.system === undefined ? undefined : systemPromptFile)
            : buildClaudeArgs(asked, systemPromptFile, onText !== undefined),
          env: this.environment(),
          cwd: agentFolder ?? emptyFolder,
          stdin: claudeInput(schemaInPrompt ? `${prompt}\n\n${describeSchema(schema)}` : prompt, request.files),
          signal,
        },
        new ClaudeOutputReader(this.config.auth, isAgent ? onStep : undefined, onText, this.id),
      );
    } finally {
      folder.remove();
    }
  }

  loginCommand(): LoginCommand | undefined {
    const file = this.findBinary();
    return file === undefined ? undefined : { file, args: ["auth", "login"], env: this.environment() };
  }

  private environment(): NodeJS.ProcessEnv {
    return claudeEnvironment(this.config.auth, this.folder);
  }

  private findBinary(): string | undefined {
    return findExecutable(["claude"], this.config.path);
  }

  private async query(file: string, args: string[]): Promise<string> {
    return (await queryProgram(file, args, this.environment())).stdout;
  }
}

function parseAuthStatus(output: string): z.infer<typeof authStatusSchema> | undefined {
  try {
    return authStatusSchema.safeParse(JSON.parse(output)).data;
  } catch {
    return undefined;
  }
}
