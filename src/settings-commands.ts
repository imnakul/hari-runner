import path from "node:path";
import {
  BUILT_IN_PROVIDERS,
  initialise,
  saveConfig,
  type CustomProviderConfig,
  type RunnerConfig,
  type RunnerPaths,
} from "./config.js";
import { realFolder } from "./jobs/folders.js";
import { readKey, saveKey } from "./keys.js";
import { agentNames, catalogEntry, keyPage, serviceNames } from "./providers/catalog.js";
import { providerIdSchema } from "./schemas.js";
import { askSecret, print, printError } from "./terminal.js";

const RESTART = "If hari-runner is running, restart it to use this.";

export type AddOptions = {
  url?: string | undefined;
  command?: string | undefined;
  model?: string | undefined;
  "no-key"?: boolean | undefined;
};

const isBuiltIn = (id: string): id is keyof typeof BUILT_IN_PROVIDERS => Object.hasOwn(BUILT_IN_PROVIDERS, id);

/** The config entry of a provider the user added, or `undefined` for a built-in or unknown one. */
export function customEntry(config: RunnerConfig, id: string): CustomProviderConfig | undefined {
  const entry = Object.entries(config.providers).find(([name]) => name === id)?.[1];
  return entry !== undefined && "type" in entry ? entry : undefined;
}

function newEntry(name: string, options: AddOptions): CustomProviderConfig | undefined {
  if (options.url !== undefined) {
    // A program on this computer rarely needs a key. Everything else does.
    return { type: "openai", enabled: true, baseUrl: options.url, needsKey: !options.url.startsWith("http://") };
  }
  if (options.command !== undefined) return { type: "acp", enabled: true, command: options.command.trim().split(/\s+/) };
  return catalogEntry(name);
}

/** `hari-runner add`: switch on a built-in provider, a known service or agent, or any other one. */
export async function add(paths: RunnerPaths, name: string | undefined, options: AddOptions): Promise<number> {
  if (name === undefined) {
    print(`Services:  ${serviceNames().join(", ")}
Agents:    ${agentNames().join(", ")}

  hari-runner add openrouter
  hari-runner add my-service --url https://api.example.com/v1 --model some-model
  hari-runner add my-agent --command "my-agent acp"`);
    return 0;
  }
  if (!providerIdSchema.safeParse(name).success) {
    printError("A provider's name may use a-z, 0-9 and -, and must start with a letter.");
    return 2;
  }
  const { config } = initialise(paths);
  const model = options.model === undefined ? {} : { model: options.model };
  if (isBuiltIn(name)) {
    if (options.url !== undefined || options.command !== undefined) {
      printError(`"${name}" is a built-in provider. Choose another name.`);
      return 2;
    }
    saveConfig(paths, { ...config, providers: { ...config.providers, [name]: { ...config.providers[name], enabled: true, ...model } } });
    print(`${name} is on. ${RESTART}`);
    return 0;
  }
  const existing = options.url === undefined && options.command === undefined ? customEntry(config, name) : undefined;
  const found = existing ?? newEntry(name, options);
  if (found === undefined) {
    printError(`hari-runner does not know "${name}" yet. Add its address with --url, or its program with --command. \`hari-runner add\` shows examples.`);
    return 2;
  }
  const noKey = options["no-key"] === true && found.type === "openai" ? { needsKey: false } : {};
  const entry: CustomProviderConfig = { ...found, ...noKey, enabled: true, ...model };
  saveConfig(paths, { ...config, providers: { ...config.providers, [name]: entry } });
  print(`Added ${entry.label ?? name}. ${RESTART}`);
  if (entry.model === undefined && entry.type === "openai") {
    print(`Choose its usual model with \`hari-runner add ${name} --model <model>\`, or name one in each request.`);
  }
  if (entry.type === "acp") {
    print(`Install and sign in to it with its own program (\`${entry.command[0] ?? name}\`), then run \`hari-runner doctor --test\`.`);
    return 0;
  }
  if (!entry.needsKey || readKey(paths.home, name, entry.keyVariable) !== undefined) return 0;
  return askForKey(paths, name, entry.label ?? name);
}

/** Ask for an API key and save it. */
export async function askForKey(paths: RunnerPaths, id: string, label: string): Promise<number> {
  const page = keyPage(id);
  if (page !== undefined) print(`Get a key at ${page}`);
  const key = await askSecret(`Paste your ${label} API key (it stays hidden): `);
  if (!/^[\x21-\x7e]+$/.test(key)) {
    printError(`${key === "" ? "No key given" : "That does not look like a key"}. Try again with \`hari-runner login ${id}\`.`);
    return 1;
  }
  saveKey(paths.home, id, key);
  print("Saved on this computer only. Next: `hari-runner doctor --test`.");
  return 0;
}

/** `hari-runner remove`: switch off a built-in provider, or forget an added one and its key. */
export function remove(paths: RunnerPaths, name: string | undefined): number {
  const { config } = initialise(paths);
  if (name === undefined || !Object.hasOwn(config.providers, name)) {
    printError(`Say which provider: ${Object.keys(config.providers).join(", ")}`);
    return 2;
  }
  if (config.defaultProvider === name) {
    printError(`${name} is your default provider. First change "defaultProvider" in ${paths.config}.`);
    return 1;
  }
  const others = Object.fromEntries(Object.entries(config.providers).filter(([id]) => id !== name));
  const providers = isBuiltIn(name) ? { ...config.providers, [name]: { ...config.providers[name], enabled: false } } : others;
  saveConfig(paths, { ...config, fallback: config.fallback.filter((id) => id !== name), providers });
  if (!isBuiltIn(name)) saveKey(paths.home, name, undefined);
  print(`${name} is ${isBuiltIn(name) ? "off" : "removed"}. ${RESTART}`);
  return 0;
}

/** `hari-runner allow`: let agents work in a folder. Without a folder, list the allowed ones. */
export function allow(paths: RunnerPaths, folder: string | undefined): number {
  const { config } = initialise(paths);
  if (folder === undefined) {
    print(config.agentFolders.length === 0 ? "Agents may not work anywhere yet." : config.agentFolders.join("\n"));
    return 0;
  }
  const real = realFolder(path.resolve(folder));
  if (real === undefined) {
    printError(`There is no folder at ${path.resolve(folder)}.`);
    return 1;
  }
  if (!config.agentFolders.includes(real)) saveConfig(paths, { ...config, agentFolders: [...config.agentFolders, real] });
  print(`Agents may now work in ${real}
They can change files, run commands and use the web without asking, with everything your own account may do.
The folder is where they start, not a wall around them. Never give an agent a prompt that contains text from strangers.
${RESTART}`);
  return 0;
}

/** `hari-runner disallow`: take the permission for a folder back. */
export function disallow(paths: RunnerPaths, folder: string | undefined): number {
  const { config } = initialise(paths);
  // The folder may have been deleted since, so also compare the plain path.
  const names = folder === undefined ? [] : [folder, path.resolve(folder), realFolder(path.resolve(folder))];
  const kept = config.agentFolders.filter((entry) => !names.includes(entry));
  if (kept.length === config.agentFolders.length) {
    printError(`Say which folder: ${config.agentFolders.join(", ") || "none is allowed"}`);
    return 2;
  }
  saveConfig(paths, { ...config, agentFolders: kept });
  print(`Agents may no longer start there. ${RESTART}`);
  return 0;
}
