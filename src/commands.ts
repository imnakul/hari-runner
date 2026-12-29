import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { spawn } from "cross-spawn";
import { startInBackground, stopRunning } from "./background.js";
import { add, allow, askForKey, connect as allowAddress, customEntry, disallow, disconnect, remove } from "./settings-commands.js";
import { createClient, HariRunnerError, type GenerateRequest, type GenerateResult, type HariRunnerClient } from "./client.js";
import { initialise, loadConfig, runnerPaths } from "./config.js";
import { errorMessage } from "./errors.js";
import { createProviders } from "./providers/index.js";
import type { Provider, ProviderCheck } from "./providers/types.js";
import { startRunner } from "./runner.js";
import { runStarter } from "./starter.js";
import { createStartup } from "./startup.js";
import { print, printError } from "./terminal.js";
import { VERSION } from "./version.js";

const TEST_TIMEOUT_MS = 120_000;

const HELP = `hari-runner ${VERSION}
Run your AI subscription anywhere: in your scripts, apps or own product. No API key, no extra API cost.

  hari-runner setup              Create the config and check your providers
  hari-runner login <provider>   Sign in with the provider's own login page, or save an API key
  hari-runner doctor [--test]    Check everything. --test sends one short prompt to each provider
  hari-runner start              Start the runner. Keep it open while jobs should run
                                 --background starts it without a window
  hari-runner stop               Stop it. Unfinished jobs continue next time
  hari-runner startup on|off     Start it by itself when you sign in to this computer
  hari-runner ask "<prompt>"     Try a prompt. Options: --provider <id> --model <name> --effort <level>
                                 --folder <folder>
                                 --file <file> (an image or document, can be repeated)
  hari-runner token              Print the token your app needs
  hari-runner connect <address>  Let a web page or browser extension use the runner. An extension may also start it
  hari-runner disconnect <address>  Take that back

More providers
  hari-runner add                List the services and agents you can add
  hari-runner add <name>         Add one. Options: --model <name> --url <address> --command "<program>" --no-key
  hari-runner add <name> --claude --label "<label>"  Add another Claude account
  hari-runner remove <name>      Remove it, or switch off a built-in one

Full agent mode (off until you allow a folder)
  hari-runner allow [folder]     Let agents work in a folder, or list the allowed ones
  hari-runner disallow <folder>  Take that back

Settings: ${runnerPaths().config}`;

/** Runs one command and returns the exit code. */
export async function main(argv: string[]): Promise<number> {
  try {
    const { positionals, values } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        test: { type: "boolean" },
        provider: { type: "string", short: "p" },
        model: { type: "string", short: "m" },
        effort: { type: "string" },
        background: { type: "boolean" },
        claude: { type: "boolean" },
        label: { type: "string" },
        folder: { type: "string" },
        file: { type: "string", short: "f", multiple: true },
        url: { type: "string" },
        command: { type: "string" },
        "no-key": { type: "boolean" },
      },
    });
    if (values.version) { print(VERSION); return 0; }
    const [command, argument] = positionals;
    if (values.help || command === undefined) { print(HELP); return 0; }
    switch (command) {
      case "setup": return await setup();
      case "doctor": return await doctor(values.test === true);
      case "login": return await login(argument);
      case "start": return values.background === true ? await startHidden() : await start();
      case "stop": return await stop();
      case "startup": return await startup(argument);
      case "connect": return await allowAddress(runnerPaths(), argument);
      case "disconnect": return await disconnect(runnerPaths(), argument);
      // Run by the browser, never by hand.
      case "starter": await runStarter(runnerPaths()); return 0;
      case "ask": return await ask(argument, values);
      case "add": return await add(runnerPaths(), argument, values);
      case "remove": return remove(runnerPaths(), argument);
      case "allow": return allow(runnerPaths(), argument);
      case "disallow": return disallow(runnerPaths(), argument);
      case "token": print(initialise(runnerPaths()).token); return 0;
      default: printError(`Unknown command "${command}".\n\n${HELP}`); return 2;
    }
  } catch (error) {
    printError(`Error: ${errorMessage(error)}`);
    return 1;
  }
}

function loadProviders(): Provider[] {
  const paths = runnerPaths();
  return createProviders(initialise(paths).config, paths.home);
}

function connect(): HariRunnerClient {
  const paths = runnerPaths();
  return createClient({ token: initialise(paths).token, url: `http://127.0.0.1:${loadConfig(paths).port}` });
}

async function setup(): Promise<number> {
  const paths = runnerPaths();
  const { created } = initialise(paths);
  print(created ? `Created ${paths.config}` : `Using ${paths.config}`);
  return doctor(false);
}

const PAYS: Record<ProviderCheck["auth"], string> = {
  plan: "uses your plan",
  "api-key": "uses an API key",
  own: "uses its own sign-in",
  none: "needs no key",
};

/** Installed and not known to be signed out. Some tools cannot tell, so only a test shows whether they work. */
const mayWork = (check: ProviderCheck): boolean => check.installed && check.login !== "signed-out";

function describe(check: ProviderCheck): string {
  const state = !check.installed ? "not installed" : check.login === "signed-in" ? "ready" : check.login === "signed-out" ? "not signed in" : "sign-in unknown";
  const mark = !mayWork(check) ? "-- " : check.login === "signed-in" ? "OK " : "?  ";
  const version = check.version === undefined ? "" : ` ${check.version}`;
  return [
    `${mark} ${check.label}${version}: ${state} (${PAYS[check.auth]})`,
    ...(check.help === undefined ? [] : [`     ${check.help}`]),
    ...check.warnings.map((warning) => `     Note: ${warning}`),
  ].join("\n");
}

/** Exit code 0 means at least one provider can be used. */
async function doctor(test: boolean): Promise<number> {
  const providers = loadProviders();
  const checks = await Promise.all(providers.map(async (provider) => ({ provider, check: await provider.check() })));
  checks.forEach(({ check }) => { print(describe(check)); });
  const ready = checks.filter(({ check }) => mayWork(check));
  if (ready.length === 0) {
    print("\nNo provider is ready yet. Follow one of the steps above, then run `hari-runner doctor`.");
    return 1;
  }
  if (!test) {
    print("\nNext: `hari-runner doctor --test` sends one short prompt to each ready provider.");
    return 0;
  }
  print("\nSending one short prompt to each ready provider...");
  const outcomes = await Promise.all(
    ready.map(async ({ provider }) => {
      const started = Date.now();
      try {
        const { text } = await provider.generate({ prompt: "Reply with the single word: ready" }, AbortSignal.timeout(TEST_TIMEOUT_MS), () => undefined);
        print(`OK  ${provider.label} answered "${text.slice(0, 60)}" in ${((Date.now() - started) / 1000).toFixed(1)}s`);
        return true;
      } catch (error) {
        print(`--  ${provider.label} failed: ${errorMessage(error)}`);
        return false;
      }
    }),
  );
  return outcomes.every(Boolean) ? 0 : 1;
}

async function login(id: string | undefined): Promise<number> {
  const paths = runnerPaths();
  const providers = loadProviders();
  const provider = providers.find((candidate) => candidate.id === id);
  if (provider === undefined) {
    printError(`Say which provider: ${providers.map((candidate) => candidate.id).join(", ")}`);
    return 2;
  }
  const entry = customEntry(initialise(paths).config, provider.id);
  if (entry?.type === "openai") {
    if (!entry.needsKey) { print(`${provider.label} needs no key.`); return 0; }
    const saved = await askForKey(paths, provider.id, provider.label);
    return saved === 0 ? resumeJobs(provider.id) : saved;
  }
  const command = provider.loginCommand();
  if (command === undefined) {
    printError((await provider.check()).help ?? `${provider.label} is not installed.`);
    return 1;
  }
  print(`Opening ${provider.label}'s own sign-in. hari-runner never sees your password or login token.\n`);
  const exitCode = await new Promise<number>((resolve, reject) => {
    const child = spawn(command.file, command.args, { env: command.env, stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (code) => { resolve(code ?? 1); });
  });
  return exitCode === 0 ? resumeJobs(provider.id) : exitCode;
}

async function resumeJobs(provider: string): Promise<number> {
  try {
    await connect().resumeProvider(provider);
    print("Waiting jobs for this provider will now continue.");
  } catch (error) {
    // The usual cases during setup: the runner is not started yet, or was started before the provider was added.
    if (!(error instanceof HariRunnerError && (error.code === "unreachable" || error.code === "not_found"))) throw error;
  }
  return 0;
}

async function startHidden(): Promise<number> {
  const outcome = await startInBackground(runnerPaths());
  print(outcome === "started" ? "hari-runner is running in the background. Stop it with `hari-runner stop`." : "hari-runner is already running.");
  return 0;
}

async function stop(): Promise<number> {
  print((await stopRunning(runnerPaths())) === "stopped" ? "Stopped. Unfinished jobs will continue next time." : "hari-runner is not running.");
  return 0;
}

async function startup(choice: string | undefined): Promise<number> {
  const setting = createStartup(runnerPaths());
  if (choice === "on" || choice === "off") await setting.set(choice === "on");
  else if (choice !== undefined) {
    printError("Say on or off: hari-runner startup on");
    return 2;
  }
  print((await setting.isOn()) ? "hari-runner starts by itself when you sign in." : "hari-runner does not start by itself.");
  return 0;
}

async function start(): Promise<number> {
  let requestStop = (): void => undefined;
  const stopRequested = new Promise<void>((resolve) => { requestStop = resolve; });
  const runner = await startRunner({ control: { stop: () => { requestStop(); }, startup: createStartup(runnerPaths()) } });
  print(`hari-runner is ready at ${runner.url}\nKeep this window open. Press Ctrl+C to stop.`);
  await new Promise<void>((resolve) => {
    process.once("SIGINT", () => { resolve(); });
    process.once("SIGTERM", () => { resolve(); });
    void stopRequested.then(resolve);
  });
  print("Stopping. Unfinished jobs will continue next time.");
  await runner.stop();
  return 0;
}

type AskOptions = { provider?: string | undefined; model?: string | undefined; effort?: string | undefined; folder?: string | undefined; file?: string[] | undefined };

async function ask(prompt: string | undefined, options: AskOptions): Promise<number> {
  if (prompt === undefined) {
    printError('Add a prompt: hari-runner ask "Write a caption about chai"');
    return 2;
  }
  const request: GenerateRequest = {
    prompt,
    ...(options.provider === undefined ? {} : { provider: options.provider }),
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.effort === undefined ? {} : { effort: options.effort }),
    ...(options.file === undefined ? {} : { attachments: options.file.map((file) => ({ name: path.basename(file), data: readFileSync(file, "base64") })) }),
  };
  const client = connect();
  const result =
    options.folder === undefined ? await client.generate(request) : await askAgent(client, { ...request, agentFolder: path.resolve(options.folder) });
  print(result.text);
  result.steps?.forEach((step) => { printError(`Did: ${step}`); });
  result.warnings.forEach((warning) => { printError(`Note: ${warning}`); });
  return 0;
}

/** Agent work can take longer than a connection may stay open, so it runs as a job. Ctrl+C cancels it. */
async function askAgent(client: HariRunnerClient, request: GenerateRequest): Promise<GenerateResult> {
  const { id } = await client.createJob(request);
  printError(`The agent is working (job ${id}). Press Ctrl+C to cancel it.`);
  const interrupt = new AbortController();
  const onInterrupt = (): void => { interrupt.abort(); };
  process.once("SIGINT", onInterrupt);
  try {
    const { result, error, status } = await client.waitForJob(id, interrupt.signal);
    if (result) return result;
    throw new Error([error?.message ?? `The job is ${status}.`, ...(error?.steps ?? []).map((step) => `Did: ${step}`)].join("\n"));
  } catch (error) {
    if (!interrupt.signal.aborted) throw error;
    await client.cancelJob(id);
    throw new Error("Cancelled. The agent may already have changed things.", { cause: error });
  } finally {
    process.off("SIGINT", onInterrupt);
  }
}
