import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CommandCodeProvider } from "../src/providers/command-code/provider.js";
import { OpenCodeProvider, TEXT_CONFIG } from "../src/providers/opencode/provider.js";
import { credentialVariables } from "../src/providers/process.js";
import { installFake, noSteps, PNG, setEnv, tempFolder } from "./helpers.js";

const plan = { enabled: true, auth: "plan" } as const;
const openCode = (): OpenCodeProvider => new OpenCodeProvider({ ...plan, path: installFake("opencode", "fake-opencode.mjs") });
const commandCode = (): CommandCodeProvider => new CommandCodeProvider({ ...plan, path: installFake("cmdc", "fake-command-code.mjs") });
const signal = (): AbortSignal => AbortSignal.timeout(20_000);
const newLog = (): string => {
  const log = path.join(tempFolder(), "log.jsonl");
  setEnv({ FAKE_LOG: log });
  return log;
};
const read = (log: string): unknown[] => readFileSync(log, "utf8").trim().split("\n").map((line): unknown => JSON.parse(line));

describe("OpenCode", () => {
  it("answers without tools, keys or traces in the user's history", async () => {
    setEnv({ OPENAI_API_KEY: "test-key" });
    const log = newLog();
    const output = await openCode().generate({ prompt: "Write about chai", model: "x/y" }, signal(), noSteps);
    expect(output).toEqual({ text: "The answer", model: "x/y", warnings: [] });
    const [run, deleted] = read(log);
    expect(run).toMatchObject({ config: TEXT_CONFIG, key: null });
    const { args, prompt, cwd } = z.object({ args: z.array(z.string()), prompt: z.string(), cwd: z.string() }).parse(run);
    expect(args).toContain("--pure");
    expect(args).not.toContain("--auto");
    expect(prompt).toContain("Write about chai");
    expect(existsSync(cwd)).toBe(false);
    expect(deleted).toEqual({ deleted: "ses_1" });
  });

  it.each([
    ["tool", "tool_blocked"],
    ["limit", "limit_reached"],
    ["bad-model", "model_unavailable"],
    ["bad-key", "login_required"],
  ])("%s becomes %s", async (mode, code) => {
    setEnv({ FAKE_MODE: mode });
    await expect(openCode().generate({ prompt: "hi" }, signal(), noSteps)).rejects.toMatchObject({ code });
  });

  it("passes on images, but not to a model that cannot see them", async () => {
    const log = newLog();
    const files = [{ name: "photo.png", type: "image/png", data: PNG }];
    expect((await openCode().generate({ prompt: "hi", model: "x/eyes", files }, signal(), noSteps)).warnings).toEqual([]);
    expect(read(log)[0]).toMatchObject({ files: [PNG.toString("base64")] });
    await expect(openCode().generate({ prompt: "hi", model: "x/blind", files }, signal(), noSteps)).rejects.toMatchObject({ code: "invalid_request" });
    expect((await openCode().generate({ prompt: "hi", files }, signal(), noSteps)).warnings.join()).toMatch(/could not check/);
  });

  it("works as an agent, and keeps the session so the user can look it up", async () => {
    setEnv({ FAKE_MODE: "tool" });
    const log = newLog();
    const agentFolder = realpathSync.native(tempFolder());
    const steps: string[] = [];
    const output = await openCode().generate({ prompt: "Fix it", agentFolder }, signal(), (step) => steps.push(step));
    expect(output.text).toBe("The answer");
    expect(steps).toEqual(["bash: ls -la"]);
    const entries = read(log);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ prompt: "Fix it", config: { share: "disabled" } });
    expect(z.object({ cwd: z.string() }).parse(entries[0]).cwd).toBe(agentFolder);
  });

  it("counts a crash of an agent as a step, but not a version that is too old", async () => {
    const stepsAfter = async (mode: string): Promise<string[]> => {
      setEnv({ FAKE_MODE: mode });
      const steps: string[] = [];
      await openCode().generate({ prompt: "Fix it", agentFolder: tempFolder() }, signal(), (step) => steps.push(step)).catch(() => undefined);
      return steps;
    };
    expect(await stepsAfter("crash")).toHaveLength(1);
    expect(await stepsAfter("too-old")).toEqual([]);
  });

  it("says that OpenCode 2 does not work yet", async () => {
    setEnv({ FAKE_MODE: "version-2" });
    expect(await openCode().check()).toMatchObject({ installed: true, version: "2.6.7", login: "unknown" });
  });

  it("shows sign-in, and warns when only the free models work", async () => {
    expect(await openCode().check()).toMatchObject({ installed: true, version: "1.19.6", login: "signed-in", auth: "own" });
    setEnv({ FAKE_MODE: "free" });
    expect((await openCode().check()).warnings.join()).toMatch(/free models/);
    setEnv({ FAKE_MODE: "signed-out" });
    expect(await openCode().check()).toMatchObject({ login: "signed-out" });
  });
});

describe("Command Code", () => {
  it("answers with every tool denied and without the API key", async () => {
    setEnv({ COMMAND_CODE_API_KEY: "test-key" });
    const log = newLog();
    const output = await commandCode().generate({ prompt: "Write about chai" }, signal(), noSteps);
    expect(output).toEqual({ text: "The answer", warnings: [] });
    const [run] = read(log);
    expect(run).toMatchObject({ key: null, settings: { permissions: { deny: ["*"] } } });
    expect(z.object({ args: z.array(z.string()) }).parse(run).args).not.toContain("--yolo");
  });

  it.each([
    ["tool", "tool_blocked"],
    ["limit", "limit_reached"],
    ["no-credits", "limit_reached"],
    ["signed-out", "login_required"],
    ["bad-model", "model_unavailable"],
  ])("%s becomes %s", async (mode, code) => {
    setEnv({ FAKE_MODE: mode });
    await expect(commandCode().generate({ prompt: "hi" }, signal(), noSteps)).rejects.toMatchObject({ code });
  });

  it("works as an agent, and reports each tool once", async () => {
    setEnv({ FAKE_MODE: "tool" });
    const log = newLog();
    const steps: string[] = [];
    await commandCode().generate({ prompt: "Fix it", agentFolder: tempFolder() }, signal(), (step) => steps.push(step));
    expect(steps).toEqual(["shell_command: ls"]);
    const [run] = read(log);
    expect(run).toMatchObject({ prompt: "Fix it", settings: null });
    expect(z.object({ args: z.array(z.string()) }).parse(run).args).toContain("--yolo");
  });

  it("shows sign-in without passing on the account name", async () => {
    const check = await commandCode().check();
    expect(check).toMatchObject({ installed: true, version: "1.100.3", login: "signed-in" });
    expect(JSON.stringify(check)).not.toContain("private@example.com");
    setEnv({ FAKE_MODE: "signed-out" });
    expect(await commandCode().check()).toMatchObject({ login: "signed-out" });
  });
});

it("finds variables that hold keys, and leaves ordinary ones alone", () => {
  setEnv({ GROQ_API_KEY: "x", AWS_PROFILE: "x", GITHUB_TOKEN: "x", MY_KEYBOARD: "x", TOKENIZERS_PARALLELISM: "x" });
  const found = credentialVariables();
  expect(found).toEqual(expect.arrayContaining(["GROQ_API_KEY", "AWS_PROFILE", "GITHUB_TOKEN"]));
  expect(found).not.toContain("MY_KEYBOARD");
  expect(found).not.toContain("TOKENIZERS_PARALLELISM");
});
