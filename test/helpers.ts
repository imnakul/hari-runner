import { chmodSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished, vi } from "vitest";
import { z } from "zod";
import { configSchema, type RunnerConfig } from "../src/config.js";
import { JobEngine } from "../src/jobs/engine.js";
import { JobStore } from "../src/jobs/store.js";
import { silentLogger } from "../src/logger.js";
import type { Provider, ProviderOutput, ProviderRequest, StepListener, TextListener } from "../src/providers/types.js";

export const START = Date.parse("2026-01-05T08:00:00Z"); // a Monday
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

/** A small red square. */
export const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC", "base64");

export function tempFolder(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hari-runner-test-"));
  onTestFinished(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // A new Codex folder starts a background download that can still be writing for a moment.
    }
  });
  return dir;
}

type Answer = (request: ProviderRequest, signal: AbortSignal, onStep: StepListener, onText?: TextListener) => Promise<ProviderOutput> | ProviderOutput;

export type FakeProvider = Provider & { calls: ProviderRequest[]; answer: Answer };

export const say = (text: string): ProviderOutput => ({ text, warnings: [] });

export function fakeProvider(id: string, answer: Answer = () => say(`${id} answer`)): FakeProvider {
  const provider: FakeProvider = {
    id,
    label: id,
    supportsAgent: true,
    files: { images: true, pdfs: false },
    calls: [],
    answer,
    check: () => Promise.resolve({ id, label: id, auth: "plan", agent: true, installed: true, login: "signed-in", warnings: [] }),
    generate: async (request, signal, onStep, onText) => {
      provider.calls.push(request);
      return provider.answer(request, signal, onStep, onText);
    },
    loginCommand: () => undefined,
  };
  return provider;
}

/** An answer that never comes, until it is aborted. */
export const hang: Answer = (_request, signal) =>
  new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => { reject(signal.reason instanceof Error ? signal.reason : new Error("aborted")); });
  });

export type Harness = {
  engine: JobEngine;
  store: JobStore;
  clock: { now: number };
  /** Move time forward and let the engine react. */
  advance: (ms: number) => Promise<void>;
  settle: () => Promise<void>;
};

/** An engine with a hand-driven clock. */
export function harness(
  providers: Provider[],
  options: { config?: Partial<RunnerConfig>; database?: string; clock?: { now: number } } = {},
): Harness {
  const clock = options.clock ?? { now: START };
  const store = new JobStore(options.database ?? ":memory:");
  const engine = new JobEngine({
    store,
    providers,
    config: { ...configSchema.parse({ defaultProvider: providers[0]?.id }), ...options.config },
    logger: silentLogger,
    now: () => clock.now,
    retryDelaysMs: [1_000, 1_000],
  });
  const settle = async (): Promise<void> => {
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  };
  return {
    engine,
    store,
    clock,
    settle,
    advance: async (ms) => {
      clock.now += ms;
      engine.tick();
      await settle();
    },
  };
}

export function setEnv(values: Record<string, string>): void {
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  onTestFinished(() => { vi.unstubAllEnvs(); });
}

/** Install a fake program the way npm does: a script on macOS and Linux, a .cmd file on Windows. */
export function installFake(name: string, fixture: string): string {
  const source = path.join(import.meta.dirname, "fixtures", fixture);
  const dir = tempFolder();
  if (process.platform === "win32") {
    const file = path.join(dir, `${name}.cmd`);
    writeFileSync(file, `@echo off\r\n"${process.execPath}" "${source}" %*\r\n`);
    return file;
  }
  const file = path.join(dir, name);
  copyFileSync(source, file);
  chmodSync(file, 0o755);
  return file;
}

export const noSteps = (): void => undefined;

export type FakeService = {
  url: string;
  requests: { path: string; authorization: string | undefined; body: string }[];
};

/** A small web server that gives every request the same reply. */
export async function fakeService(status: number, reply: unknown, headers: Record<string, string> = {}): Promise<FakeService> {
  const requests: FakeService["requests"] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; }).on("end", () => {
      requests.push({ path: request.url ?? "", authorization: request.headers.authorization, body });
      response.writeHead(status, { "content-type": "application/json", ...headers }).end(typeof reply === "string" ? reply : JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  onTestFinished(() => { server.close(); server.closeAllConnections(); });
  const { port } = z.object({ port: z.number() }).parse(server.address());
  return { url: `http://127.0.0.1:${port}/v1`, requests };
}
