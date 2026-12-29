import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { initialise, loadConfig, type RunnerPaths } from "./config.js";

const START_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 20_000;
const POLL_MS = 150;

/** The program behind the `hari-runner` command. */
export const CLI_FILE = fileURLToPath(new URL("./cli.js", import.meta.url));

export const logFile = (paths: RunnerPaths): string => path.join(paths.home, "runner.log");

const healthSchema = z.object({ name: z.literal("hari-runner") });

const address = (paths: RunnerPaths): string => `http://127.0.0.1:${loadConfig(paths).port}`;

/** Whether hari-runner, and not some other program, answers on its port. */
export async function isRunning(paths: RunnerPaths): Promise<boolean> {
  try {
    const response = await fetch(`${address(paths)}/v1/health`, { signal: AbortSignal.timeout(2_000) });
    return healthSchema.safeParse(await response.json()).success;
  } catch {
    return false;
  }
}

async function until(condition: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await condition()) return true;
    await new Promise((resolve) => { setTimeout(resolve, POLL_MS); });
  }
  return false;
}

/**
 * Start hari-runner without a window, and wait until it answers. It goes on after this program ends.
 * Does nothing when it already runs. Its log goes to `runner.log`, which starts empty each time.
 */
export async function startInBackground(paths: RunnerPaths, cli = CLI_FILE): Promise<"started" | "already-running"> {
  if (await isRunning(paths)) return "already-running";
  initialise(paths);
  const log = openSync(logFile(paths), "w", 0o600);
  let ended = false;
  try {
    const child = spawn(process.execPath, [cli, "start"], {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log, log],
      cwd: paths.home,
      env: { ...process.env, HARI_RUNNER_HOME: paths.home },
    });
    child.once("error", () => { ended = true; });
    child.once("exit", () => { ended = true; });
    child.unref();
  } finally {
    closeSync(log);
  }
  await until(async () => ended || (await isRunning(paths)), START_TIMEOUT_MS);
  // If two were started at the same moment, one ends because the other has the port. That is fine.
  if (await isRunning(paths)) return "started";
  throw new Error(`hari-runner did not start. The reason is in ${logFile(paths)}.`);
}

/** Ask a running hari-runner to stop, and wait until it has. */
export async function stopRunning(paths: RunnerPaths): Promise<"stopped" | "not-running"> {
  if (!(await isRunning(paths))) return "not-running";
  const response = await fetch(`${address(paths)}/v1/stop`, { method: "POST", headers: { Authorization: `Bearer ${initialise(paths).token}` } });
  if (!response.ok) throw new Error("This hari-runner cannot be stopped from here. Close its window, or press Ctrl+C there.");
  if (await until(async () => !(await isRunning(paths)), STOP_TIMEOUT_MS)) return "stopped";
  throw new Error("hari-runner is still finishing its work. Try again in a moment.");
}
