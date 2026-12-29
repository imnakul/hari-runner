import type { FileSupport } from "../attachments/index.js";
import type { Attachment } from "../attachments/text.js";
import type { ModelOption, ProviderStatus } from "../schemas.js";

export type ProviderRequest = {
  prompt: string;
  system?: string;
  model?: string;
  /** Only given to a provider with `takesEffort`. */
  effort?: string;
  schema?: Record<string, unknown>;
  /** Set for a full agent job: the folder to work in, with tools switched on. Otherwise: text only. */
  agentFolder?: string;
  /** Files to show to the model, only of the kinds in `Provider.files`. */
  files?: readonly Attachment[];
};

export type ProviderOutput = {
  text: string;
  /** Set when the provider returned structured data itself. The engine validates it either way. */
  json?: unknown;
  model?: string;
  warnings: string[];
};

export type ProviderCheck = Omit<ProviderStatus, "onHold" | "images">;

/** Hears about each thing an agent does, such as `Bash: npm test`. */
export type StepListener = (step: string) => void;

/** Hears the answer piece by piece while it is being written. */
export type TextListener = (piece: string) => void;

/** A command to run in the user's own terminal, where the provider handles sign-in itself. */
export type LoginCommand = { file: string; args: string[]; env: NodeJS.ProcessEnv };

/**
 * The seam between hari-runner and any AI tool. To add a provider, implement this
 * and pass it to `startRunner`.
 *
 * Rules every provider follows:
 * - run the provider's own unmodified program, and never read its login files;
 * - without `agentFolder`, return text only, with file, shell and web access switched off;
 * - with it, call `onStep` before or as soon as each tool runs, because a job that has
 *   started changing things is never repeated automatically;
 * - call `onText`, if given, with each new piece of the answer. A provider that only knows the whole answer ignores it;
 * - throw `RunnerError`, so the engine knows whether to wait, retry or stop.
 */
export type Provider = {
  readonly id: string;
  readonly label: string;
  /** Whether it can work as a full agent. */
  readonly supportsAgent: boolean;
  /** Files it can take as they are. Documents it cannot take reach it as text. */
  readonly files: FileSupport;
  /** The model it uses when a request names none, if the config sets one. */
  readonly model?: string | undefined;
  /** Whether it can be told how hard to think. */
  readonly takesEffort?: boolean;
  /** How hard it thinks when a request does not say, if the config sets it. */
  readonly effort?: string | undefined;
  check(): Promise<ProviderCheck>;
  /** The models it offers now. Must not use the plan. Empty when they cannot be read. */
  listModels?(): Promise<ModelOption[]>;
  /** Must stop its child processes and reject with `signal.reason` when aborted. */
  generate(request: ProviderRequest, signal: AbortSignal, onStep: StepListener, onText?: TextListener): Promise<ProviderOutput>;
  /** `undefined` when the program is not installed, or sign-in does not use a program. */
  loginCommand(): LoginCommand | undefined;
};
