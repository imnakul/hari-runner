import { existsSync } from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { startInBackground } from "./background.js";
import type { RunnerPaths } from "./config.js";
import { errorMessage } from "./errors.js";
import { changeRegistry, deleteFile, thisComputer, writeOwnFile, writeScript, type System } from "./system.js";

/**
 * The name a browser extension uses to reach the starter (native messaging). The starter is a small
 * program that a browser may run for the extensions listed in its file. It can only start hari-runner.
 */
export const STARTER_NAME = "io.github.imnakul.hari_runner";

const WINDOWS_BROWSERS = ["Google\\Chrome", "Microsoft\\Edge", "Chromium", "BraveSoftware\\Brave-Browser", "Vivaldi"];
const MAC_BROWSERS = ["Google/Chrome", "Microsoft Edge", "Chromium", "BraveSoftware/Brave-Browser", "Vivaldi"];
const LINUX_BROWSERS = ["google-chrome", "microsoft-edge", "chromium", "BraveSoftware/Brave-Browser", "vivaldi"];

/** The extensions among the allowed addresses. */
export function extensionAddresses(addresses: readonly string[]): string[] {
  return addresses.flatMap((address) => /^chrome-extension:\/\/[a-p]{32}(?=\/?$)/.exec(address)?.[0] ?? []);
}

/** Let exactly these extensions use the starter. With none, take it away from every browser. */
export async function registerStarter(paths: RunnerPaths, extensions: readonly string[], system: System = thisComputer): Promise<void> {
  const isOn = extensions.length > 0;
  const text = (): string =>
    `${JSON.stringify(
      {
        name: STARTER_NAME,
        description: "Starts hari-runner",
        path: writeScript(system, paths, "starter", ["starter"]),
        type: "stdio",
        allowed_origins: extensions.map((address) => `${address}/`),
      },
      null,
      2,
    )}\n`;

  if (system.platform === "win32") {
    const file = path.join(paths.home, "starter.json");
    if (isOn) writeOwnFile(file, text());
    for (const browser of WINDOWS_BROWSERS) {
      const key = `HKCU\\Software\\${browser}\\NativeMessagingHosts\\${STARTER_NAME}`;
      // Leave nothing behind for browsers that are not on this computer.
      if (isOn && (await system.registry(["query", `HKCU\\Software\\${browser}`])) !== 0) continue;
      if (isOn) await changeRegistry(system, ["add", key, "/ve", "/t", "REG_SZ", "/d", file, "/f"]);
      else if ((await system.registry(["query", key])) === 0) await changeRegistry(system, ["delete", key, "/f"]);
    }
    if (!isOn) deleteFile(file);
    return;
  }
  const isMac = system.platform === "darwin";
  const base = isMac ? path.join(system.userFolder, "Library", "Application Support") : path.join(system.userFolder, ".config");
  for (const browser of isMac ? MAC_BROWSERS : LINUX_BROWSERS) {
    const file = path.join(base, browser, "NativeMessagingHosts", `${STARTER_NAME}.json`);
    if (!isOn) deleteFile(file);
    else if (existsSync(path.join(base, browser))) writeOwnFile(file, text());
  }
}

/**
 * Answer one message from a browser: start hari-runner and say whether that worked.
 * What the message says does not matter, so an extension cannot ask for anything else.
 */
export async function runStarter(
  paths: RunnerPaths,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
  start: (paths: RunnerPaths) => Promise<unknown> = startInBackground,
): Promise<void> {
  // The browser closes the program's input when it is no longer needed.
  await new Promise<void>((resolve) => {
    input.once("data", () => { resolve(); });
    input.once("end", () => { resolve(); });
  });
  let answer: { ok: true } | { ok: false; message: string };
  try {
    await start(paths);
    answer = { ok: true };
  } catch (error) {
    answer = { ok: false, message: errorMessage(error) };
  }
  // Each message is its length in 4 bytes, in the computer's own order, and then JSON.
  const body = Buffer.from(JSON.stringify(answer));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(body.length);
  await new Promise<void>((resolve) => { output.write(Buffer.concat([length, body]), () => { resolve(); }); });
  input.destroy();
}
