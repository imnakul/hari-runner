import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { CLI_FILE } from "./background.js";
import type { RunnerPaths } from "./config.js";

/** The parts of the computer that sign-in and browser entries need. Tests replace them. */
export type System = {
  platform: NodeJS.Platform;
  /** The user's own folder. */
  userFolder: string;
  /** Runs Windows' `reg` and returns its exit code. */
  registry: (args: string[]) => Promise<number>;
  node: string;
  cli: string;
};

export const thisComputer: System = {
  platform: process.platform,
  userFolder: homedir(),
  registry: (args) =>
    new Promise((resolve, reject) => {
      const child = spawn("reg", args, { stdio: "ignore", windowsHide: true });
      child.once("error", reject);
      child.once("close", (code) => { resolve(code ?? 1); });
    }),
  node: process.execPath,
  cli: CLI_FILE,
};

/** Change the registry of this user, never of the whole computer. */
export async function changeRegistry(system: System, args: string[]): Promise<void> {
  if ((await system.registry(args)) !== 0) throw new Error("Windows did not allow the change to your registry.");
}

/** `%` starts a variable in a batch file. */
const batch = (text: string): string => `"${text.replaceAll("%", "%%")}"`;

/** In single quotes, a shell leaves everything alone. */
const shell = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/**
 * Write a small script that runs one hari-runner command. Browsers and sign-in start programs
 * without the settings of the user's terminal, so the script brings the ones that matter.
 */
export function writeScript(system: System, paths: RunnerPaths, name: string, args: readonly string[]): string {
  const isWindows = system.platform === "win32";
  const file = path.join(paths.home, `${name}.${isWindows ? "bat" : "sh"}`);
  const lines = isWindows
    ? [
        "@echo off",
        // The paths below may contain letters outside the old Windows alphabet.
        "chcp 65001 >nul",
        `set "HARI_RUNNER_HOME=${paths.home.replaceAll("%", "%%")}"`,
        `${batch(system.node)} ${batch(system.cli)} ${args.join(" ")}`,
      ]
    : [
        "#!/bin/sh",
        `export PATH=${shell(process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin")}`,
        `export HARI_RUNNER_HOME=${shell(paths.home)}`,
        `exec ${shell(system.node)} ${shell(system.cli)} ${args.join(" ")}`,
      ];
  const end = isWindows ? "\r\n" : "\n";
  writeFileSync(file, lines.join(end) + end, { mode: 0o700 });
  chmodSync(file, 0o700);
  return file;
}

export function writeOwnFile(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

export const deleteFile = (file: string): void => { rmSync(file, { force: true }); };
