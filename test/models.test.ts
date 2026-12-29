import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { createClient } from "../src/client.js";
import { RunnerError } from "../src/errors.js";
import { silentLogger } from "../src/logger.js";
import { ClaudeProvider } from "../src/providers/claude/provider.js";
import { buildCodexAgentArgs, buildCodexArgs } from "../src/providers/codex/provider.js";
import { buildCommandCodeArgs } from "../src/providers/command-code/provider.js";
import { readAntigravityModels, readCodexModels, readCommandCodeModels, readOpenCodeModels } from "../src/providers/models.js";
import { startRunner } from "../src/runner.js";
import { fakeProvider, harness, installFake, noSteps, setEnv, tempFolder } from "./helpers.js";

describe("reading each tool's list of models", () => {
  it("keeps the Codex models that Codex shows, with their levels", () => {
    const list = JSON.stringify({
      models: [
        { slug: "gpt-a", display_name: "GPT-A", visibility: "list", supported_reasoning_levels: [{ effort: "low", description: "" }, { effort: "ultra" }], extra: 1 },
        { slug: "gpt-hidden", visibility: "hide" },
        { slug: "gpt-b", visibility: "list" },
      ],
    });
    expect(readCodexModels(list)).toEqual([
      { id: "gpt-a", label: "GPT-A", efforts: ["low", "ultra"] },
      { id: "gpt-b", label: "gpt-b", efforts: [] },
    ]);
  });

  it("gives an empty list for output it cannot read", () => {
    expect(readCodexModels("error: unknown command")).toEqual([]);
    expect(readCodexModels("{}")).toEqual([]);
    expect(readOpenCodeModels("")).toEqual([]);
  });

  it("reads Antigravity, OpenCode and Command Code", () => {
    expect(readAntigravityModels("Fetching available models...\ngemini-4-high\tGemini 4 (High)\r\ngemini-4-low\tGemini 4 (Low)\n")).toEqual([{ id: "gemini-4", label: "Gemini 4", efforts: [] }]);
    expect(readOpenCodeModels("opencode/big-pickle\r\nsome words here\nopenrouter/a/b:free\n").map((model) => model.id)).toEqual(["opencode/big-pickle", "openrouter/a/b:free"]);
    expect(
      readCommandCodeModels("Available models  ·  119 models\n\nOpen Source\n\ndeepseek/v4-pro    long/context reasoning\nmoonshotai/kimi  a & b (default)\n").map((model) => model.id),
    ).toEqual(["deepseek/v4-pro", "moonshotai/kimi"]);
  });

  it("keeps Command Code's models without a maker, and marks the free ones", () => {
    const list = "Available models  ·  3 models\n\nStealth\n\nstealth/crux:free    FREE stealth model\nmaker/open    FREE for now\n\nAnthropic\n\nclaude-opus-5-6    most intelligent, not free\n\nDocs:  https://example.com/models\n\nDecision models (headless only)\ntypesafe/jev  typed questions in\n";
    expect(readCommandCodeModels(list)).toEqual([
      { id: "stealth/crux:free", label: "stealth/crux", efforts: [], free: true },
      { id: "maker/open", label: "maker/open", efforts: [], free: true },
      { id: "claude-opus-5-6", label: "claude-opus-5-6", efforts: [] },
    ]);
  });

  it("asks Claude Code for its models, and falls back to the short names", async () => {
    const claude = new ClaudeProvider({ enabled: true, auth: "plan", path: installFake("claude", "fake-claude.mjs") });
    const efforts = ["low", "medium", "high", "xhigh", "max"];
    const models = await claude.listModels();
    expect(models).toEqual([
      { id: "sonnet", label: "Sonnet 5.6", efforts },
      { id: "opus", label: "Opus 5.6", efforts, usual: true },
      { id: "claude-haiku-4-5", label: "Haiku 4.5", efforts: [] },
    ]);
    expect(JSON.stringify(models)).not.toContain("private@example.com");
    setEnv({ FAKE_MODE: "no-models" });
    expect((await claude.listModels()).map(({ id }) => id)).toEqual(["fable", "opus", "sonnet", "haiku"]);
  });
});

describe("effort", () => {
  it("is passed to the tools that take it", () => {
    for (const args of [buildCodexArgs("m", [], "low"), buildCodexAgentArgs("m", [], "low"), buildCommandCodeArgs(false, "m", "low")]) {
      expect(args[args.indexOf("--effort") + 1]).toBe("low");
    }
    // Codex reads the prompt from stdin only when this stands last.
    expect(buildCodexArgs("m", [], "low").at(-1)).toBe("-");
    expect(buildCodexArgs()).not.toContain("--effort");
  });

  it("reaches only the main provider", async () => {
    const claude = { ...fakeProvider("claude", () => { throw new RunnerError("limit_reached", "limit"); }), takesEffort: true };
    const codex = { ...fakeProvider("codex"), takesEffort: true };
    const { engine } = harness([claude, codex]);
    await engine.generate({ prompt: "hi", effort: "high", fallback: ["codex"] });
    expect(claude.calls.map((call) => call.effort)).toEqual(["high"]);
    expect(codex.calls.map((call) => call.effort)).toEqual([undefined]);
  });

  it("is left out, with a note, for a tool that has none", async () => {
    const claude = fakeProvider("claude");
    const { engine } = harness([claude]);
    const { warnings } = await engine.generate({ prompt: "hi", effort: "high" });
    expect(claude.calls[0]).not.toHaveProperty("effort");
    expect(warnings).toEqual([expect.stringContaining("effort")]);
  });
});

describe("extra Claude accounts", () => {
  const seenSchema = z.object({ account: z.string().nullable(), loginToken: z.string().nullable(), args: z.array(z.string()) });
  const run = async (provider: ClaudeProvider, log: string): Promise<z.infer<typeof seenSchema>> => {
    await provider.generate({ prompt: "hi", effort: "low" }, new AbortController().signal, noSteps);
    return seenSchema.parse(JSON.parse(readFileSync(log, "utf8")));
  };

  it("use their own sign-in, and the usual account keeps its own", async () => {
    const log = path.join(tempFolder(), "log.json");
    setEnv({ FAKE_LOG: log, CLAUDE_CODE_OAUTH_TOKEN: "usual-account", CLAUDE_CONFIG_DIR: "/usual" });
    const config = { enabled: true, auth: "plan" as const, path: installFake("claude", "fake-claude.mjs") };
    const work = new ClaudeProvider(config, { id: "claude-work", label: "Claude - Work", folder: "/accounts/claude-work" });
    const seen = await run(work, log);
    expect(seen).toMatchObject({ account: "/accounts/claude-work", loginToken: null });
    expect(seen.args[seen.args.indexOf("--effort") + 1]).toBe("low");
    expect(await run(new ClaudeProvider(config), log)).toMatchObject({ account: "/usual", loginToken: "usual-account" });
    expect(await work.check()).toMatchObject({ id: "claude-work", label: "Claude - Work" });
    expect(work.loginCommand()?.env["CLAUDE_CONFIG_DIR"]).toBe("/accounts/claude-work");
  });
});

describe("GET /v1/providers/:id/models", () => {
  it("lists once, tolerates a failing tool and knows the defaults", async () => {
    let asked = 0;
    const claude = { ...fakeProvider("claude"), model: "opus", listModels: () => { asked += 1; return Promise.resolve([{ id: "opus", label: "Opus", efforts: ["low"] }]); } };
    const broken = { ...fakeProvider("codex"), listModels: () => Promise.reject(new Error("no")) };
    const runner = await startRunner({ home: tempFolder(), port: 0, providers: [claude, broken], logger: silentLogger });
    onTestFinished(() => runner.stop());
    const client = createClient({ token: runner.token, url: runner.url });
    const expected = { models: [{ id: "opus", label: "Opus", efforts: ["low"] }], model: "opus", effort: null };
    expect(await client.listModels("claude")).toEqual(expected);
    expect(await client.listModels("claude")).toEqual(expected);
    expect(asked).toBe(1);
    expect(await client.listModels("codex")).toEqual({ models: [], model: null, effort: null });
    await expect(client.listModels("nope")).rejects.toMatchObject({ status: 404 });
  });
});
