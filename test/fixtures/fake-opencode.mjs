#!/usr/bin/env node
// Stands in for OpenCode: prints what the real 1.19 prints for `run --format json`.
import { appendFileSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE;
const log = (entry) => { if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(entry)}\n`); };
const print = (type, body) => { console.log(JSON.stringify({ type, sessionID: "ses_1", ...body })); };

if (args[0] === "--version") console.log(mode === "version-2" ? "2.6.7" : "1.19.6");
else if (args[0] === "auth") console.log(mode === "free" ? "0 credentials" : "2 credentials");
else if (args.includes("--verbose")) console.log(["x/eyes", "x/blind"].map((id) => `${id}\n${JSON.stringify({ capabilities: { input: { image: id === "x/eyes" } } }, null, 2)}`).join("\n"));
else if (args[0] === "models") { if (mode !== "signed-out") console.log("opencode/some-free\nanthropic/some-model"); }
else if (args[0] === "session") log({ deleted: args[2] });
else {
  let prompt = "";
  for await (const chunk of process.stdin) prompt += chunk;
  const files = args.flatMap((arg, index) => (arg === "--file" ? [readFileSync(args[index + 1], "base64")] : []));
  log({ args, files, prompt, cwd: process.cwd(), config: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT), key: process.env.OPENAI_API_KEY ?? null });
  print("step_start", { part: { type: "step-start" } });
  if (mode === "limit") {
    console.error('timestamp=2026-12-27T11:13:41Z level=ERROR message="stream error" providerID=x error.error="AI_APICallError: Rate limit exceeded"');
    setInterval(() => undefined, 1_000);
  } else if (mode === "crash" || mode === "too-old") {
    if (mode === "too-old") console.error("Unknown argument: pure");
    process.exitCode = 1;
  } else if (mode === "bad-model") {
    console.error('level=ERROR message=failed error="ProviderModelNotFoundError: Model not found: nope/zzz."');
    print("error", { error: { name: "UnknownError", data: { message: "Unexpected server error" } } });
    process.exitCode = 1;
  } else if (mode === "bad-key") {
    print("error", { error: { name: "APIError", data: { message: "Wrong key", statusCode: 401 } } });
    process.exitCode = 1;
  } else {
    if (mode === "tool") {
      print("text", { part: { type: "text", messageID: "m1", text: "Let me look." } });
      print("tool_use", { part: { type: "tool", tool: "bash", state: { status: "completed", input: { command: "ls -la" } } } });
      print("step_finish", { part: { type: "step-finish", reason: "tool-calls" } });
    }
    print("text", { part: { type: "text", messageID: "m2", text: "The answer" } });
    print("step_finish", { part: { type: "step-finish", reason: "stop" } });
  }
}
