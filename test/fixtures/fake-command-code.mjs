#!/usr/bin/env node
// Stands in for Command Code, following its documentation of headless mode.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE;
const event = (body) => { console.log(JSON.stringify({ type: "event", event: body })); };
const fail = (code, error) => {
  console.log(JSON.stringify({ type: "result", subtype: "error", finalText: "", error }));
  process.exitCode = code;
};

if (args[0] === "--version") console.log("1.100.3");
else if (args[0] === "status") console.log(mode === "signed-out" ? "Not authenticated" : "Authenticated as private@example.com");
else {
  let prompt = "";
  for await (const chunk of process.stdin) prompt += chunk;
  const settings = ".commandcode/settings.json";
  if (process.env.FAKE_LOG) {
    writeFileSync(process.env.FAKE_LOG, JSON.stringify({
      args, prompt, cwd: process.cwd(),
      settings: existsSync(settings) ? JSON.parse(readFileSync(settings, "utf8")) : null,
      key: process.env.COMMAND_CODE_API_KEY ?? null,
    }));
  }
  event({ type: "run_start" });
  if (mode === "signed-out") fail(3, "Not authenticated");
  else if (mode === "limit") fail(5, "Slow down");
  else if (mode === "no-credits") fail(10, "Add credits");
  else if (mode === "bad-model") { console.error('Error: unknown model "zzz".'); process.exitCode = 1; }
  else {
    if (mode === "tool") {
      event({ type: "tool_queued", toolCallId: "t1", toolName: "shell_command", input: { command: "ls" } });
      event({ type: "tool_running", toolCallId: "t1", toolName: "shell_command" });
      event({ type: "tool_completed", toolCallId: "t1", toolName: "shell_command" });
    }
    event({ type: "text_delta", text: "The answer" });
    console.log(JSON.stringify({ type: "result", subtype: "success", finalText: "The answer" }));
  }
}
