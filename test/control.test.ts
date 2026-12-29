import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { buffer } from "node:stream/consumers";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { initialise, loadConfig, runnerPaths } from "../src/config.js";
import { silentLogger } from "../src/logger.js";
import { startRunner, type Runner } from "../src/runner.js";
import type { RunnerControl } from "../src/server/app.js";
import { add, remove } from "../src/settings-commands.js";
import { extensionAddresses, registerStarter, runStarter, STARTER_NAME } from "../src/starter.js";
import { createStartup } from "../src/startup.js";
import type { System } from "../src/system.js";
import { fakeProvider, tempFolder } from "./helpers.js";

const SHUKA = `chrome-extension://${"a".repeat(32)}`;

/** A computer whose registry is a list in memory. */
function fakeSystem(platform: NodeJS.Platform, present: string[] = []): System & { registryKeys: Map<string, string> } {
  const registryKeys = new Map(present.map((key) => [key, ""]));
  return {
    platform,
    userFolder: tempFolder(),
    node: "/opt/node's/node",
    cli: "/opt/100%/cli.js",
    registryKeys,
    registry: ([action = "", key = "", flag, name, ...rest]) => {
      const id = flag === "/v" ? `${key}\\${String(name)}` : key;
      if (action === "query") return Promise.resolve(registryKeys.has(id) ? 0 : 1);
      if (action === "delete") return Promise.resolve(registryKeys.delete(id) ? 0 : 1);
      const values = [name, ...rest];
      registryKeys.set(id, String(values[values.indexOf("/d") + 1]));
      return Promise.resolve(0);
    },
  };
}

describe("starting at sign-in", () => {
  it("adds one entry on Windows and takes it away again", async () => {
    const system = fakeSystem("win32");
    const paths = runnerPaths(tempFolder());
    const startup = createStartup(paths, system);
    expect(await startup.isOn()).toBe(false);
    await startup.set(false);
    await startup.set(true);
    expect(await startup.isOn()).toBe(true);
    expect([...system.registryKeys.values()]).toEqual([`conhost.exe --headless "${path.join(paths.home, "startup.bat")}"`]);
    const script = readFileSync(path.join(paths.home, "startup.bat"), "utf8");
    expect(script).toContain('"/opt/100%%/cli.js" start --background');
    await startup.set(false);
    expect(system.registryKeys.size).toBe(0);
  });

  it.each([["darwin", "Library/LaunchAgents/hari-runner.plist"], ["linux", ".config/autostart/hari-runner.desktop"]] as const)("writes one file on %s and deletes it again", async (platform, file) => {
    const system = fakeSystem(platform);
    const paths = runnerPaths(tempFolder());
    const startup = createStartup(paths, system);
    await startup.set(true);
    expect(await startup.isOn()).toBe(true);
    expect(readFileSync(path.join(system.userFolder, file), "utf8")).toContain("startup.sh");
    expect(readFileSync(path.join(paths.home, "startup.sh"), "utf8")).toContain(`exec '/opt/node'\\''s/node' '/opt/100%/cli.js' start --background`);
    await startup.set(false);
    expect(await startup.isOn()).toBe(false);
  });
});

describe("the starter", () => {
  it("is offered to the given extensions only, in the browsers that are there", async () => {
    const system = fakeSystem("win32", ["HKCU\\Software\\Google\\Chrome"]);
    const paths = runnerPaths(tempFolder());
    await registerStarter(paths, [SHUKA], system);
    const key = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${STARTER_NAME}`;
    expect([...system.registryKeys.keys()]).toEqual(["HKCU\\Software\\Google\\Chrome", key]);
    expect(JSON.parse(readFileSync(String(system.registryKeys.get(key)), "utf8"))).toMatchObject({ name: STARTER_NAME, type: "stdio", allowed_origins: [`${SHUKA}/`], path: path.join(paths.home, "starter.bat") });
    await registerStarter(paths, [], system);
    expect(system.registryKeys.has(key)).toBe(false);
  });

  it("is a file for each browser elsewhere", async () => {
    const system = fakeSystem("linux");
    mkdirSync(path.join(system.userFolder, ".config", "chromium"), { recursive: true });
    const file = (browser: string): string => path.join(system.userFolder, ".config", browser, "NativeMessagingHosts", `${STARTER_NAME}.json`);
    const paths = runnerPaths(tempFolder());
    await registerStarter(paths, [SHUKA], system);
    expect(existsSync(file("chromium"))).toBe(true);
    expect(existsSync(file("google-chrome"))).toBe(false);
    await registerStarter(paths, [], system);
    expect(existsSync(file("chromium"))).toBe(false);
  });

  it("knows a real extension address", () => {
    expect(extensionAddresses([SHUKA, "http://localhost:3000", "chrome-extension://short", `${SHUKA}.evil.com`])).toEqual([SHUKA]);
  });

  const talk = async (start: () => Promise<unknown>): Promise<unknown> => {
    const input = new PassThrough();
    const output = new PassThrough();
    const done = runStarter(runnerPaths(tempFolder()), input, output, start);
    input.write(Buffer.from([2, 0, 0, 0, 0x7b, 0x7d]));
    await done;
    output.end();
    const bytes = await buffer(output);
    expect(bytes.readUInt32LE(0)).toBe(bytes.length - 4);
    return JSON.parse(bytes.subarray(4).toString("utf8"));
  };

  it("starts hari-runner, or says why not", async () => {
    let started = 0;
    expect(await talk(() => { started += 1; return Promise.resolve(); })).toEqual({ ok: true });
    expect(started).toBe(1);
    expect(await talk(() => Promise.reject(new Error("Port is taken")))).toEqual({ ok: false, message: "Port is taken" });
  });
});

describe("control over HTTP", () => {
  async function start(control?: RunnerControl): Promise<(method: string, address: string, body?: object, token?: string) => Promise<Response>> {
    const runner: Runner = await startRunner({ home: tempFolder(), port: 0, providers: [fakeProvider("claude")], logger: silentLogger, ...(control === undefined ? {} : { control }) });
    onTestFinished(() => runner.stop());
    return (method, address, body, token = runner.token) =>
      fetch(`${runner.url}${address}`, { method, headers: { Authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }

  it("stops and switches sign-in start, only with the token", async () => {
    let on = false;
    let stops = 0;
    const startup = { isOn: () => Promise.resolve(on), set: (value: boolean) => { on = value; return Promise.resolve(); } };
    const call = await start({ stop: () => { stops += 1; }, startup });
    expect((await call("POST", "/v1/stop", undefined, "wrong")).status).toBe(401);
    expect((await call("PATCH", "/v1/startup", { enabled: true }, "wrong")).status).toBe(401);
    expect(await (await call("GET", "/v1/startup")).json()).toEqual({ enabled: false });
    expect(await (await call("PATCH", "/v1/startup", { enabled: true })).json()).toEqual({ enabled: true });
    expect((await call("PATCH", "/v1/startup", { enabled: "yes" })).status).toBe(400);
    expect(on).toBe(true);
    expect(stops).toBe(0);
    expect((await call("POST", "/v1/stop")).status).toBe(200);
    await vi.waitFor(() => { expect(stops).toBe(1); });
  });

  it("is not there when hari-runner is part of another app", async () => {
    const call = await start();
    expect((await call("POST", "/v1/stop")).status).toBe(404);
    expect((await call("GET", "/v1/startup")).status).toBe(404);
  });
});

describe("adding a Claude account", () => {
  it("saves it, and removing it deletes only its own sign-in", async () => {
    const paths = runnerPaths(tempFolder());
    initialise(paths);
    expect(await add(paths, "claude-work", { claude: true, label: "Claude - Work" })).toBe(0);
    expect(loadConfig(paths).providers["claude-work"]).toEqual({ type: "claude", enabled: true, label: "Claude - Work" });
    const mine = path.join(paths.home, "accounts", "claude-work");
    const other = path.join(paths.home, "accounts", "claude-home");
    for (const folder of [mine, other]) { mkdirSync(folder, { recursive: true }); writeFileSync(path.join(folder, "x"), ""); }
    expect(remove(paths, "claude-work")).toBe(0);
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(await add(paths, "claude", { claude: true })).toBe(2);
  });
});
