#!/usr/bin/env node
// Stands in for Claude Code: checks how it is started, then prints what the real one prints.
import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.358 (Claude Code)"); process.exit(0); }
if (args[0] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "private@example.com" })); process.exit(0); }

const systemFile = args[args.indexOf("--system-prompt-file") + 1];
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
if (process.env.FAKE_LOG) {
  writeFileSync(process.env.FAKE_LOG, JSON.stringify({
    args, prompt, cwd: process.cwd(),
    system: args.includes("--system-prompt-file") ? readFileSync(systemFile, "utf8") : null,
    apiKey: process.env.ANTHROPIC_API_KEY ?? null,
  }));
}
const print = (record) => { console.log(JSON.stringify(record)); };
const mode = process.env.FAKE_MODE;
print({ type: "system", subtype: "init", tools: mode === "tools" || mode === "agent" ? ["Bash"] : [], mcp_servers: [], model: "fake", apiKeySource: mode === "key" ? "ANTHROPIC_API_KEY" : "none" });
if (mode === "agent") {
  const use = (name, input) => ({ type: "tool_use", id: name, name, input });
  print({ type: "assistant", message: { content: [{ type: "text", text: "On it" }, use("Bash", { command: "npm test" })] } });
  print({ type: "assistant", message: { content: [use("Edit", { file_path: "a.ts" }), use("StructuredOutput", {})] } });
}
if (["tools", "key", "hang"].includes(mode ?? "")) setInterval(() => undefined, 1_000);
else print({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: `You said: ${prompt}` });
