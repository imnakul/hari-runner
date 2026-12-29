import { spawn as spawnNative, type ChildProcess } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "cross-spawn";
import type { Attachment } from "../attachments/text.js";
import { RunnerError } from "../errors.js";
import type { ProviderOutput } from "./types.js";

const IS_WINDOWS = process.platform === "win32";
const KILL_GRACE_MS = 3_000;
const STDERR_TAIL_CHARS = 4_000;

/**
 * Where installers put command-line tools. Apps started from a desktop icon do not
 * get the terminal's PATH, so searching PATH alone misses them.
 * Adapted from MonoCode's `gui_search_path` (see NOTICE).
 */
function extraSearchDirs(): string[] {
  const home = homedir();
  const local = process.env["LOCALAPPDATA"];
  const roaming = process.env["APPDATA"];
  if (IS_WINDOWS) {
    return [
      path.join(home, ".local", "bin"),
      ...(roaming ? [path.join(roaming, "npm")] : []),
      path.join(home, ".opencode", "bin"),
      ...(local ? [path.join(local, "agy", "bin"), path.join(local, "Programs", "Antigravity")] : []),
    ];
  }
  return [
    path.join(home, ".local", "bin"),
    path.join(home, ".claude", "local"),
    path.join(home, ".npm-global", "bin"),
    path.join(home, ".antigravity", "bin"),
    path.join(home, ".opencode", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
  ];
}

function isExecutable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (!IS_WINDOWS) accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Find a program by name. An explicit path from the config wins, and is never silently replaced. */
export function findExecutable(names: readonly string[], override?: string): string | undefined {
  if (override !== undefined) return isExecutable(override) ? path.resolve(override) : undefined;
  const pathDirs = (process.env["PATH"] ?? "").split(path.delimiter).filter((dir) => dir !== "");
  // Prefer a real .exe over npm's .cmd wrapper, which has a much shorter argument limit.
  const suffixes = IS_WINDOWS ? [".exe", ".cmd"] : [""];
  for (const suffix of suffixes) {
    for (const dir of [...pathDirs, ...extraSearchDirs()]) {
      for (const name of names) {
        const candidate = path.join(dir, name + suffix);
        if (isExecutable(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

/** Copy of this process's environment without the named variables. Windows names ignore case. */
export function environmentWithout(blocked: readonly string[]): NodeJS.ProcessEnv {
  const blockedKeys = new Set(blocked.map((name) => name.toUpperCase()));
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !blockedKeys.has(name.toUpperCase())));
}

/** Names from the list that are set to something. */
export function presentVariables(names: readonly string[]): string[] {
  return names.filter((name) => (process.env[name] ?? "").trim() !== "");
}

export type WorkFolder = {
  dir: string;
  /** Save attachments for tools that only take files from disk. Returns their full paths. */
  addFiles(files: readonly Attachment[]): string[];
  remove(): void;
};

/** An empty folder, so the AI tool never picks up a project's files or instructions. */
export function createWorkFolder(): WorkFolder {
  const dir = mkdtempSync(path.join(tmpdir(), "hari-runner-"));
  return {
    dir,
    addFiles: (files) =>
      files.map(({ type, data }, index) => {
        // Never use the given name in a path. The prompt already tells the AI which file is which.
        const file = path.join(dir, `attachment-${index + 1}.${type.split("/")[1] ?? "bin"}`);
        writeFileSync(file, data);
        return file;
      }),
    // Windows can hold a file for a moment after its process exits, hence the retries.
    remove: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // A leftover empty temp folder is harmless, and must not turn a good answer into an error.
      }
    },
  };
}

function signalTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  if (IS_WINDOWS) {
    spawnNative("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on(
      "error",
      () => child.kill(),
    );
    return;
  }
  try {
    // A negative pid targets the whole process group, so helpers stop too.
    process.kill(-child.pid, signal);
  } catch {
    // The group has already gone.
  }
}

export type RunOptions = {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdin?: string;
  signal: AbortSignal;
  onLine?: (line: string) => void;
  onErrorLine?: (line: string) => void;
};

export type RunOutcome = { exitCode: number | null; stdout: string; stderr: string };

/** Run a program to completion. Aborting stops its whole process tree and rejects with the abort reason. */
export async function runProcess(options: RunOptions): Promise<RunOutcome> {
  options.signal.throwIfAborted();
  const child = spawn(options.file, options.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: !IS_WINDOWS,
    windowsHide: true,
  });

  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let killTimer: NodeJS.Timeout | undefined;

    const stop = (): void => {
      signalTree(child, "SIGTERM");
      killTimer = setTimeout(() => { signalTree(child, "SIGKILL"); }, KILL_GRACE_MS);
    };
    options.signal.addEventListener("abort", stop, { once: true });

    const finish = (): void => {
      clearTimeout(killTimer);
      options.signal.removeEventListener("abort", stop);
    };

    child.on("error", (error) => {
      finish();
      reject(new RunnerError("provider_error", `Could not start ${path.basename(options.file)}: ${error.message}`, { cause: error }));
    });
    createInterface({ input: child.stderr, crlfDelay: Infinity }).on("line", (line) => {
      stderr = `${stderr}${line}\n`.slice(-STDERR_TAIL_CHARS);
      options.onErrorLine?.(line);
    });
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
      if (options.onLine) options.onLine(line);
      else stdout += `${line}\n`;
    });
    child.on("close", (exitCode) => {
      finish();
      if (options.signal.aborted) {
        const reason: unknown = options.signal.reason;
        reject(reason instanceof Error ? reason : new RunnerError("cancelled", "Stopped."));
        return;
      }
      resolve({ exitCode, stdout, stderr });
    });
    // The program may exit before reading its input. Its exit code tells the real story.
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.stdin ?? "");
  });
}

/** Turns a program's line-by-line output into an answer. */
export type OutputReader = {
  /** Returns an error when the run must be stopped immediately. */
  read(line: string): RunnerError | undefined;
  /** The same for the program's error output, for tools that report some problems only there. */
  readError?(line: string): RunnerError | undefined;
  /** Called once the program has ended. Throws when there is no usable answer. */
  finish(exitCode: number | null, stderr: string): ProviderOutput;
};

/** Run a program and let `reader` watch it, so a run that goes wrong is stopped at once. */
export async function runWithReader(options: Omit<RunOptions, "onLine" | "onErrorLine">, reader: OutputReader): Promise<ProviderOutput> {
  const stop = new AbortController();
  const stopOn = (problem: RunnerError | undefined): void => {
    if (problem) stop.abort(problem);
  };
  const outcome = await runProcess({
    ...options,
    signal: AbortSignal.any([options.signal, stop.signal]),
    onLine: (line) => { stopOn(reader.read(line)); },
    onErrorLine: (line) => { stopOn(reader.readError?.(line)); },
  });
  return reader.finish(outcome.exitCode, outcome.stderr);
}

/** `output` is stdout and stderr together, because tools disagree about where a status message goes. */
export type QueryResult = { stdout: string; output: string; exitCode: number | null };

/** Ask a program something quick, such as its version. A failure or timeout gives an empty answer. */
export async function queryProgram(file: string, args: string[], env: NodeJS.ProcessEnv, options: { stdin?: string; timeoutMs?: number } = {}): Promise<QueryResult> {
  const { stdin, timeoutMs = 20_000 } = options;
  const folder = createWorkFolder();
  try {
    const outcome = await runProcess({ file, args, env, cwd: folder.dir, signal: AbortSignal.timeout(timeoutMs), ...(stdin === undefined ? {} : { stdin }) });
    return { stdout: outcome.stdout, output: `${outcome.stdout}\n${outcome.stderr}`, exitCode: outcome.exitCode };
  } catch {
    return { stdout: "", output: "", exitCode: null };
  } finally {
    folder.remove();
  }
}

const SECRET_NAME = /(?:^|_)(?:API_?KEY|ACCESS_KEY(?:_ID)?|TOKEN|SECRET|PAT)$/;
const CLOUD_NAME = /^(?:AWS|AZURE|CLOUDFLARE|DATABRICKS|GOOGLE|SNOWFLAKE|VERTEX)_/;

/**
 * Names of set variables that hold a key or a cloud account. Tools that work with dozens of AI
 * services pick these up by themselves, and could then bill an account the user did not choose.
 */
export function credentialVariables(): string[] {
  return presentVariables(Object.keys(process.env)).filter((name) => SECRET_NAME.test(name.toUpperCase()) || CLOUD_NAME.test(name.toUpperCase()));
}

/** The first version number in a program's `--version` output. */
export function versionIn(output: string): { version?: string } {
  const version = /\d+\.\d+\.\d+/.exec(output)?.[0];
  return version === undefined ? {} : { version };
}
