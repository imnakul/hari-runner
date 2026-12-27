import path from "node:path";
import { describe, expect, it } from "vitest";
import { RunnerError } from "../src/errors.js";
import { runAcpPrompt } from "../src/providers/acp/run.js";
import type { ProviderOutput, ProviderRequest } from "../src/providers/types.js";
import { noSteps, PNG, setEnv, tempFolder } from "./helpers.js";

const FIXTURE = path.join(import.meta.dirname, "fixtures", "fake-agent.mjs");

function run(mode: string, signal = new AbortController().signal, files?: ProviderRequest["files"]): Promise<ProviderOutput> {
  setEnv({ FAKE_MODE: mode });
  return runAcpPrompt(
    { provider: "fake", argv: [process.execPath, FIXTURE], blockedVariables: ["OPENAI_API_KEY"] },
    { prompt: "Write about chai", system: "Be brief", ...(files === undefined ? {} : { files }) },
    signal,
    noSteps,
  );
}

describe("running an ACP agent", () => {
  it("sends the prompt and hides blocked API keys", async () => {
    setEnv({ OPENAI_API_KEY: "test-key" });
    const { text } = await run("echo");
    expect(text).toMatch(/^key=none /);
    expect(text).toContain("Instructions:\nBe brief");
    expect(text).toContain("Request:\nWrite about chai");
  });

  it("lets an agent job use tools, and reports each one once", async () => {
    setEnv({ FAKE_MODE: "tool" });
    const steps: string[] = [];
    const output = await runAcpPrompt(
      { provider: "fake", argv: [process.execPath, FIXTURE], blockedVariables: [] },
      { prompt: "Clean up", agentFolder: tempFolder() },
      new AbortController().signal,
      (step) => steps.push(step),
    );
    expect(output.text).toBe("done");
    expect(steps).toEqual(["rm -rf /"]);
  });

  it("shows images, and says so when the agent cannot see them", async () => {
    const files = [{ name: "a.png", type: "image/png", data: PNG }];
    expect((await run("echo", undefined, files)).text).toContain(`[image/png ${PNG.toString("base64")}]`);
    await expect(run("blind", undefined, files)).rejects.toMatchObject({ code: "invalid_request", message: /cannot look at images/ });
  });

  it("passes on the agent's own words about a failure", async () => {
    await expect(run("error-after-text")).rejects.toMatchObject({ message: "Something broke." });
    await expect(run("limit")).rejects.toMatchObject({ code: "limit_reached" });
  });

  it("returns only the last message, without the thinking", async () => {
    expect((await run("two-messages")).text).toBe("The answer");
  });

  it.each([
    ["signed-out", "login_required"],
    ["error-after-text", "provider_error"],
    ["error-as-answer", "limit_reached"],
    ["tool", "tool_blocked"],
    ["cut-off", "invalid_output"],
    ["crash", "provider_error"],
  ])("%s becomes %s, never an answer", async (mode, code) => {
    await expect(run(mode)).rejects.toMatchObject({ code });
  });

  it("stops a silent agent when the job times out", async () => {
    const controller = new AbortController();
    setTimeout(() => { controller.abort(new RunnerError("timeout", "late")); }, 700);
    const started = Date.now();
    await expect(run("hang", controller.signal)).rejects.toMatchObject({ code: "timeout" });
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
