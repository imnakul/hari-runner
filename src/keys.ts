import path from "node:path";
import { z } from "zod";
import { ensurePrivateFolder, readIfExists, writePrivateFile } from "./files.js";

/**
 * API keys for added services such as OpenRouter, saved by `hari-runner login`. They have their own
 * file, so that the config stays safe to share. Plan sign-ins never come here: each tool keeps its own.
 */
const keysSchema = z.record(z.string(), z.string());

const keysFile = (home: string): string => path.join(home, "keys.json");

function readKeys(home: string): Record<string, string> {
  const raw = readIfExists(keysFile(home));
  if (raw === undefined) return {};
  try {
    return keysSchema.parse(JSON.parse(raw));
  } catch {
    // Without the original error, which could quote a key.
    throw new Error(`${keysFile(home)} is damaged. Delete it, then add your keys again with \`hari-runner login\`.`);
  }
}

/** The key for a provider: from its environment variable if that is set, otherwise the saved one. */
export function readKey(home: string, provider: string, variable: string | undefined): string | undefined {
  const fromEnvironment = variable === undefined ? undefined : process.env[variable]?.trim();
  return fromEnvironment || readKeys(home)[provider];
}

/** Save a key, or remove it with `undefined`. */
export function saveKey(home: string, provider: string, key: string | undefined): void {
  const others = Object.entries(readKeys(home)).filter(([id]) => id !== provider);
  ensurePrivateFolder(home);
  writePrivateFile(keysFile(home), `${JSON.stringify(Object.fromEntries(key === undefined ? others : [...others, [provider, key]]), null, 2)}\n`);
}
