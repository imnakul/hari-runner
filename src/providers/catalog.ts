import { createAgentRegistry } from "acpx/agent-registry";
import type { AcpProviderConfig, OpenAiProviderConfig } from "../config.js";

type Service = Pick<OpenAiProviderConfig, "label" | "baseUrl" | "model" | "keyVariable"> & {
  /** Where to get a key. Left out for programs on your own computer, which need none. */
  keyPage?: string;
};

/** Services that `hari-runner add <name>` knows. Any other works too, with `--url`. */
const SERVICES: Record<string, Service> = {
  openrouter: {
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    keyVariable: "OPENROUTER_API_KEY",
    keyPage: "https://openrouter.ai/keys",
    // Picks one of OpenRouter's free models, so nobody pays without choosing to.
    model: "openrouter/free",
  },
  groq: { label: "Groq", baseUrl: "https://api.groq.com/openai/v1", keyVariable: "GROQ_API_KEY", keyPage: "https://console.groq.com/keys" },
  "gemini-api": {
    label: "Gemini API",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    keyVariable: "GEMINI_API_KEY",
    keyPage: "https://aistudio.google.com/apikey",
  },
  deepseek: { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", keyVariable: "DEEPSEEK_API_KEY", keyPage: "https://platform.deepseek.com/api_keys" },
  mistral: { label: "Mistral", baseUrl: "https://api.mistral.ai/v1", keyVariable: "MISTRAL_API_KEY", keyPage: "https://console.mistral.ai/api-keys" },
  "openai-api": { label: "OpenAI API", baseUrl: "https://api.openai.com/v1", keyVariable: "OPENAI_API_KEY", keyPage: "https://platform.openai.com/api-keys" },
  ollama: { label: "Ollama", baseUrl: "http://127.0.0.1:11434/v1" },
  lmstudio: { label: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1" },
};

/** Already built in, or the same program under another name. */
const NOT_AS_AGENT = new Set(["claude", "codex", "antigravity", "opencode"]);

const agentRegistry = createAgentRegistry();

export const serviceNames = (): string[] => Object.keys(SERVICES);

/** Coding agents that acpx knows how to start. */
export const agentNames = (): string[] => agentRegistry.list().filter((name) => !NOT_AS_AGENT.has(name));

export const keyPage = (name: string): string | undefined => (Object.hasOwn(SERVICES, name) ? SERVICES[name]?.keyPage : undefined);

/** The config for a known service or agent, or `undefined` for an unknown name. */
export function catalogEntry(name: string): OpenAiProviderConfig | AcpProviderConfig | undefined {
  const service = Object.hasOwn(SERVICES, name) ? SERVICES[name] : undefined;
  if (service !== undefined) {
    const { keyPage: page, ...config } = service;
    return { type: "openai", enabled: true, needsKey: page !== undefined, ...config };
  }
  if (!agentNames().includes(name)) return undefined;
  const launch = agentRegistry.resolve(name);
  return { type: "acp", enabled: true, command: typeof launch === "string" ? launch.split(" ") : [...launch] };
}
