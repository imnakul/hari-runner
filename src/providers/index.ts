import path from "node:path";
import type { CustomProviderConfig, RunnerConfig } from "../config.js";
import { AntigravityProvider } from "./antigravity.js";
import { ClaudeProvider } from "./claude/provider.js";
import { CodexProvider } from "./codex/provider.js";
import { CommandCodeProvider } from "./command-code/provider.js";
import { AcpProvider } from "./custom/acp.js";
import { OpenAiProvider } from "./custom/openai.js";
import { OpenCodeProvider } from "./opencode/provider.js";
import type { Provider } from "./types.js";

/** acpx logs an agent in with any `ACPX_AUTH_*` key it finds, even when the plan should be used. */
function removeInheritedKeyGrants(): void {
  for (const name of Object.keys(process.env)) {
    if (name.toUpperCase().startsWith("ACPX_AUTH_")) Reflect.deleteProperty(process.env, name);
  }
}

function createCustomProvider(id: string, config: CustomProviderConfig, home: string): Provider {
  switch (config.type) {
    case "openai": return new OpenAiProvider(id, config, home);
    case "acp": return new AcpProvider(id, config);
    case "claude": return new ClaudeProvider({ ...config, auth: "plan" }, { id, label: config.label ?? id, folder: accountFolder(home, id) });
  }
}

/** Where an extra Claude account keeps its sign-in. hari-runner never looks inside. */
export function accountFolder(home: string, id: string): string {
  return path.join(home, "accounts", id);
}

/** All providers that are switched on in the config: the built-in ones first, then the ones the user added. */
export function createProviders(config: RunnerConfig, home: string): Provider[] {
  removeInheritedKeyGrants();
  const { claude, codex, antigravity, opencode, "command-code": commandCode, ...custom } = config.providers;
  return [
    ...(claude.enabled ? [new ClaudeProvider(claude)] : []),
    ...(codex.enabled ? [new CodexProvider(codex, home)] : []),
    ...(antigravity.enabled ? [new AntigravityProvider(antigravity, home)] : []),
    ...(opencode.enabled ? [new OpenCodeProvider(opencode)] : []),
    ...(commandCode.enabled ? [new CommandCodeProvider(commandCode)] : []),
    ...Object.entries(custom).flatMap(([id, entry]) => (entry.enabled ? [createCustomProvider(id, entry, home)] : [])),
  ];
}
