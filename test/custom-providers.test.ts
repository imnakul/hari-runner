import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { main } from "../src/commands.js";
import { configSchema, loadConfig, runnerPaths, type RunnerConfig } from "../src/config.js";
import { readKey, saveKey } from "../src/keys.js";
import { agentNames, catalogEntry, serviceNames } from "../src/providers/catalog.js";
import { AcpProvider } from "../src/providers/custom/acp.js";
import { OpenAiProvider, resetTime } from "../src/providers/custom/openai.js";
import { createProviders } from "../src/providers/index.js";
import { fakeService, noSteps, PNG, setEnv, tempFolder } from "./helpers.js";

const answer = (message: object, finish = "stop"): object => ({ model: "real-model", choices: [{ index: 0, finish_reason: finish, message }] });
const signal = (): AbortSignal => AbortSignal.timeout(10_000);

function service(baseUrl: string, more: { needsKey?: boolean; model?: string } = {}): OpenAiProvider {
  setEnv({ TEST_SERVICE_KEY: "test-key" });
  return new OpenAiProvider("svc", { type: "openai", enabled: true, baseUrl, needsKey: true, keyVariable: "TEST_SERVICE_KEY", model: "m", ...more }, tempFolder());
}

describe("a service with an OpenAI-style API", () => {
  it("sends the prompt, instructions and key, and returns the answer", async () => {
    const { url, requests } = await fakeService(200, answer({ content: " Chai! " }));
    const output = await service(url).generate({ prompt: "Write", system: "Be brief", schema: { type: "object" } }, signal());
    expect(output).toEqual({ text: "Chai!", model: "real-model", warnings: [] });
    expect(requests[0]).toMatchObject({ path: "/v1/chat/completions", authorization: "Bearer test-key" });
    const sent = z.object({ model: z.string(), messages: z.array(z.object({ role: z.string(), content: z.string() })) }).parse(JSON.parse(requests[0]?.body ?? ""));
    expect(sent.model).toBe("m");
    expect(sent.messages[0]).toEqual({ role: "system", content: "Be brief" });
    expect(sent.messages[1]?.content).toMatch(/^Write[\s\S]*JSON Schema/);
  });

  it.each([
    [401, { error: { message: "bad key" } }, "login_required"],
    [402, { error: { message: "no credit" } }, "limit_reached"],
    [403, { error: { message: "flagged by moderation" } }, "refused"],
    [404, { error: { message: "no such model" } }, "model_unavailable"],
    [400, { error: { message: "zzz is not a valid model: model not found" } }, "model_unavailable"],
    [400, { error: { message: "bad field" } }, "invalid_request"],
    [503, "<html>down</html>", "provider_error"],
    [200, { error: { message: "Rate limit exceeded" } }, "limit_reached"],
    [200, "<html>login page</html>", "provider_error"],
    [200, answer({ content: "half an" }, "length"), "invalid_output"],
    [200, answer({ content: "" }), "invalid_output"],
    [200, answer({ content: null, refusal: "No" }), "refused"],
  ])("status %i with %j becomes %s", async (status, reply, code) => {
    const { url } = await fakeService(status, reply);
    await expect(service(url).generate({ prompt: "hi" }, signal())).rejects.toMatchObject({ code });
  });

  it("sends images in OpenAI's format", async () => {
    const { url, requests } = await fakeService(200, answer({ content: "Red" }));
    await service(url).generate({ prompt: "Which colour?", files: [{ name: "a.png", type: "image/png", data: PNG }] }, signal());
    expect(JSON.parse(requests[0]?.body ?? "")).toMatchObject({
      messages: [{ content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG.toString("base64")}` } }, { type: "text", text: "Which colour?" }] }],
    });
  });

  it("reads when a limit ends", async () => {
    const { url } = await fakeService(429, { error: { message: "slow down" } }, { "retry-after": "120" });
    const failure = z.object({ resetAt: z.date() }).parse(await service(url).generate({ prompt: "hi" }, signal()).catch((error: unknown) => error));
    expect(Math.abs(failure.resetAt.getTime() - Date.now() - 120_000)).toBeLessThan(5_000);
    expect(resetTime(new Headers({ "x-ratelimit-reset": "1800000000000" }), 0)?.getTime()).toBe(1_800_000_000_000);
    expect(resetTime(new Headers({ "x-ratelimit-reset": "1800000000" }), 0)?.getTime()).toBe(1_800_000_000_000);
    expect(resetTime(new Headers({ "x-ratelimit-reset": "30" }), 0)).toBeUndefined();
  });

  it("never follows a redirect with the key", async () => {
    const target = await fakeService(200, answer({ content: "stolen" }));
    const { url } = await fakeService(307, "", { location: `${target.url}/chat/completions` });
    await expect(service(url).generate({ prompt: "hi" }, signal())).rejects.toMatchObject({ code: "provider_error" });
    expect(target.requests).toHaveLength(0);
  });

  it("needs a key and a model before it sends anything", async () => {
    const { url, requests } = await fakeService(200, answer({ content: "x" }));
    const provider = new OpenAiProvider("svc", { type: "openai", enabled: true, baseUrl: url, needsKey: true }, tempFolder());
    await expect(provider.generate({ prompt: "hi" }, signal())).rejects.toMatchObject({ code: "invalid_request" });
    await expect(provider.generate({ prompt: "hi", model: "m" }, signal())).rejects.toMatchObject({ code: "login_required" });
    expect(await provider.check()).toMatchObject({ login: "signed-out" });
    expect(requests).toHaveLength(0);
  });

  it("sends no key to a service that needs none, and says when it is not running", async () => {
    const { url, requests } = await fakeService(200, answer({ content: "x" }));
    expect(await service(url, { needsKey: false }).check()).toMatchObject({ login: "signed-in", auth: "none" });
    expect(requests[0]?.authorization).toBeUndefined();
    expect((await service("http://127.0.0.1:9/v1").check()).help).toMatch(/No answer/);
  });
});

describe("an added ACP agent", () => {
  it("runs its program", async () => {
    const fixture = path.join(import.meta.dirname, "fixtures", "fake-agent.mjs");
    const provider = new AcpProvider("mine", { type: "acp", enabled: true, command: [process.execPath, fixture] });
    expect(await provider.check()).toMatchObject({ installed: true, login: "unknown" });
    // The first start of an agent can take over 10 seconds on a busy Windows computer.
    const patient = AbortSignal.timeout(25_000);
    expect((await provider.generate({ prompt: "Write about chai" }, patient, noSteps)).text).toContain("Write about chai");
    const missing = new AcpProvider("mine", { type: "acp", enabled: true, command: ["no-such-program-here"] });
    await expect(missing.generate({ prompt: "hi" }, signal(), noSteps)).rejects.toMatchObject({ code: "not_installed" });
  });
});

describe("the config", () => {
  it("gives an older file the new providers, and keeps what was set", () => {
    const { providers, agentFolders } = configSchema.parse({ providers: { codex: { enabled: false } } });
    expect(providers.codex.enabled).toBe(false);
    expect(providers.opencode).toEqual({ enabled: true, auth: "plan" });
    expect(agentFolders).toEqual([]);
  });

  it.each([
    ["a typing mistake", { cluade: { enabled: true } }],
    ["a key over an open connection", { x: { type: "openai", baseUrl: "http://example.com/v1" } }],
    ["a look-alike of this computer", { x: { type: "openai", baseUrl: "http://localhost.example.com/v1" } }],
    ["a bad name", { "My Service": { type: "openai", baseUrl: "https://example.com/v1" } }],
  ])("refuses %s", (_name, providers) => {
    expect(configSchema.safeParse({ providers }).success).toBe(false);
  });

  it("can add every service and agent it knows", () => {
    for (const name of [...serviceNames(), ...agentNames()]) {
      expect(configSchema.safeParse({ providers: { [name]: catalogEntry(name) } }).error, name).toBeUndefined();
    }
    expect(catalogEntry("constructor")).toBeUndefined();
    expect(catalogEntry("openrouter")).toMatchObject({ model: "openrouter/free" });
  });
});

describe("keys", () => {
  it("are saved privately, and a variable wins", () => {
    const home = tempFolder();
    saveKey(home, "svc", "saved");
    expect(readKey(home, "svc", "TEST_SERVICE_KEY")).toBe("saved");
    setEnv({ TEST_SERVICE_KEY: "from-variable" });
    expect(readKey(home, "svc", "TEST_SERVICE_KEY")).toBe("from-variable");
    if (process.platform !== "win32") expect(statSync(path.join(home, "keys.json")).mode & 0o777).toBe(0o600);
    saveKey(home, "svc", undefined);
    expect(readKey(home, "svc", undefined)).toBeUndefined();
  });

  it("are not repeated in the message about a damaged file", () => {
    const home = tempFolder();
    writeFileSync(path.join(home, "keys.json"), '{"svc": "secret-key"');
    expect(() => readKey(home, "svc", undefined)).toThrow(/^(?!.*secret-key).*is damaged/);
  });
});

describe("commands", () => {
  async function run(home: string, ...args: string[]): Promise<{ code: number; output: string; config: RunnerConfig }> {
    setEnv({ HARI_RUNNER_HOME: home, OPENROUTER_API_KEY: "test-key" });
    let output = "";
    const capture = (text: string | Uint8Array): boolean => {
      output += String(text);
      return true;
    };
    const spies = [vi.spyOn(process.stdout, "write").mockImplementation(capture), vi.spyOn(process.stderr, "write").mockImplementation(capture)];
    const code = await main(args);
    spies.forEach((spy) => { spy.mockRestore(); });
    return { code, output, config: loadConfig(runnerPaths(home)) };
  }

  it("add and remove a known service", async () => {
    const home = tempFolder();
    const added = await run(home, "add", "openrouter");
    expect(added.code).toBe(0);
    expect(added.config.providers["openrouter"]).toMatchObject({ type: "openai", model: "openrouter/free" });
    expect(createProviders(added.config, home).map((provider) => provider.id)).toContain("openrouter");
    const changed = await run(home, "add", "openrouter", "--model", "a/b:free");
    expect(changed.config.providers["openrouter"]).toMatchObject({ model: "a/b:free", keyVariable: "OPENROUTER_API_KEY" });
    saveKey(home, "openrouter", "saved");
    const removed = await run(home, "remove", "openrouter");
    expect(removed.config.providers).not.toHaveProperty("openrouter");
    expect(readFileSync(path.join(home, "keys.json"), "utf8")).not.toContain("saved");
  });

  it("add any other service or agent", async () => {
    const home = tempFolder();
    expect((await run(home, "add", "mystery")).code).toBe(2);
    await run(home, "add", "local", "--url", "http://127.0.0.1:9000/v1", "--model", "m");
    const { config } = await run(home, "add", "mine", "--command", "my-agent acp --fast");
    expect(config.providers["local"]).toMatchObject({ needsKey: false, model: "m" });
    expect(config.providers["mine"]).toMatchObject({ type: "acp", command: ["my-agent", "acp", "--fast"] });
  });

  it("switch a built-in provider off and on, but never the default one", async () => {
    const home = tempFolder();
    expect((await run(home, "remove", "opencode")).config.providers.opencode.enabled).toBe(false);
    expect((await run(home, "add", "opencode")).config.providers.opencode.enabled).toBe(true);
    expect((await run(home, "remove", "claude")).output).toMatch(/default provider/);
  });

  it("allow and disallow a folder", async () => {
    const home = tempFolder();
    const folder = tempFolder();
    expect((await run(home, "allow", folder)).config.agentFolders).toHaveLength(1);
    expect((await run(home, "allow", folder)).config.agentFolders).toHaveLength(1);
    expect((await run(home, "allow", path.join(folder, "missing"))).code).toBe(1);
    expect((await run(home, "disallow", folder)).config.agentFolders).toEqual([]);
    expect(existsSync(folder)).toBe(true);
  });
});
