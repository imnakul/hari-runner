import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RunnerError } from "../src/errors.js";
import { fakeProvider, hang, harness, HOUR, MINUTE, say, START, tempFolder, type FakeProvider, type Harness } from "./helpers.js";

type Agents = Harness & { folder: string; claude: FakeProvider; codex: FakeProvider };

/** An engine whose agents may work in one new folder. */
function agents(answer?: FakeProvider["answer"], database?: string): Agents {
  const folder = realpathSync.native(tempFolder());
  const claude = fakeProvider("claude", answer);
  const codex = fakeProvider("codex");
  return { ...harness([claude, codex], { config: { agentFolders: [folder] }, ...(database === undefined ? {} : { database }) }), folder, claude, codex };
}

describe("where an agent may work", () => {
  it("passes the folder on and returns the steps", async () => {
    const { engine, folder, claude } = agents((_request, _signal, onStep) => {
      onStep("Bash: ls");
      return say("done");
    });
    expect(await engine.generate({ prompt: "hi", agentFolder: folder })).toMatchObject({ text: "done", steps: ["Bash: ls"] });
    expect(claude.calls[0]?.agentFolder).toBe(folder);
  });

  it("is nowhere until a folder is allowed", () => {
    const { engine } = harness([fakeProvider("claude")]);
    expect(() => engine.createJob({ prompt: "hi", agentFolder: tempFolder() })).toThrow(/hari-runner allow/);
  });

  it("is only inside an allowed folder, even through a link", () => {
    const { engine, folder } = agents();
    mkdirSync(path.join(folder, "inside"));
    const outside = tempFolder();
    symlinkSync(outside, path.join(folder, "link"), "junction");
    const create = (agentFolder: string) => (): unknown => engine.createJob({ prompt: "hi", agentFolder });
    expect(create(path.join(folder, "inside"))).not.toThrow();
    expect(create(path.join(folder, "link"))).toThrow(/may not work in/);
    expect(create(path.join(folder, ".."))).toThrow(/may not work in/);
    expect(create(`${folder}-other`)).toThrow(/does not exist/);
    expect(create("inside")).toThrow(/full path/);
  });

  it("refuses a provider that can only write text, but skips one from the usual fallbacks", async () => {
    const folder = tempFolder();
    const textOnly: FakeProvider = { ...fakeProvider("openrouter"), supportsAgent: false };
    const claude = fakeProvider("claude", () => { throw new RunnerError("not_installed", "gone"); });
    const { engine, settle } = harness([claude, textOnly], { config: { agentFolders: [folder], fallback: ["openrouter"] } });
    expect(() => engine.createJob({ prompt: "hi", agentFolder: folder, provider: "openrouter" })).toThrow(/can only write text/);
    const { job } = engine.createJob({ prompt: "hi", agentFolder: folder });
    await settle();
    expect(engine.getJob(job.id)).toMatchObject({ status: "failed", error: { code: "not_installed" } });
    expect(textOnly.calls).toHaveLength(0);
  });

  it("holds back a second agent in the same folder, or one inside it", async () => {
    const { engine, folder, claude, codex, settle } = agents(hang);
    mkdirSync(path.join(folder, "inside"));
    const first = engine.createJob({ prompt: "one", agentFolder: folder });
    engine.createJob({ prompt: "two", agentFolder: path.join(folder, "inside"), provider: "codex" });
    await settle();
    expect([claude.calls.length, codex.calls.length]).toEqual([1, 0]);
    engine.cancelJob(first.job.id);
    await settle();
    expect(codex.calls).toHaveLength(1);
  });
});

describe("an agent that stops part-way", () => {
  const failing = (code: RunnerError["code"], steps: string[]): FakeProvider["answer"] => (_request, _signal, onStep) => {
    steps.forEach(onStep);
    throw new RunnerError(code, "Broken.", code === "limit_reached" ? { resetAt: new Date(START + HOUR) } : {});
  };

  it.each(["provider_error", "limit_reached", "login_required", "invalid_output"] as const)("is never started again after %s", async (code) => {
    const { engine, folder, claude, codex, advance, settle } = agents(failing(code, ["Bash: npm publish"]));
    const { job } = engine.createJob({ prompt: "hi", agentFolder: folder, fallback: ["codex"] });
    await settle();
    await advance(2 * HOUR);
    expect(engine.getJob(job.id)).toMatchObject({ status: "failed", error: { code: "agent_stopped", steps: ["Bash: npm publish"] } });
    expect([claude.calls.length, codex.calls.length]).toEqual([1, 0]);
  });

  it("is tried again if it had not done anything yet", async () => {
    const { engine, folder, claude, advance, settle } = agents(failing("provider_error", []));
    engine.createJob({ prompt: "hi", agentFolder: folder });
    await settle();
    await advance(MINUTE);
    expect(claude.calls).toHaveLength(2);
  });

  it("still holds the provider when the plan limit was reached", async () => {
    const { engine, folder, settle } = agents(failing("limit_reached", ["Edit: a.ts"]));
    engine.createJob({ prompt: "hi", agentFolder: folder });
    await settle();
    expect((await engine.checkProviders())[0]?.onHold).toMatchObject({ reason: "limit" });
  });

  it("is not started again after a restart", async () => {
    const { engine, folder, claude, settle, store } = agents(hang);
    const { job } = engine.createJob({ prompt: "hi", agentFolder: folder });
    await settle();
    await engine.stop();
    expect(store.getJob(job.id)).toMatchObject({ status: "failed", error: { code: "agent_stopped" } });
    expect(claude.calls).toHaveLength(1);
  });

  it("is not started again after a crash, while a text job is", async () => {
    const database = path.join(tempFolder(), "jobs.db");
    const crashed = agents(hang, database);
    const agent = crashed.engine.createJob({ prompt: "hi", agentFolder: crashed.folder });
    const text = crashed.engine.createJob({ prompt: "hi", provider: "codex" });
    crashed.codex.answer = hang;
    crashed.store.markRunning(text.job.id, START);
    await crashed.settle();
    crashed.store.close();
    const next = agents(undefined, database);
    next.engine.start();
    await next.settle();
    expect(next.engine.getJob(agent.job.id)).toMatchObject({ status: "failed", error: { code: "agent_stopped" } });
    expect(next.engine.getJob(text.job.id)?.status).toBe("succeeded");
    await next.engine.stop();
    next.store.close();
  });
});
