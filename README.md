<img src="https://raw.githubusercontent.com/imnakul/hari-runner/main/docs/assets/hari-runner.png" alt="hari-runner" width="360">

*Headless AI Relay Interface*

[![CI](https://github.com/imnakul/hari-runner/actions/workflows/ci.yml/badge.svg)](https://github.com/imnakul/hari-runner/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/hari-runner)](https://www.npmjs.com/package/hari-runner)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue)](LICENSE)
![Node.js 22.13 or newer](https://img.shields.io/badge/node-%3E%3D22.13-339933)
![OpenAI-compatible](https://img.shields.io/badge/API-OpenAI--compatible-black)

**Run your AI subscription anywhere: in your scripts, your apps, your own product. It uses the same plan you already pay for, so there is no API key and no extra API cost.**

Works with Claude, Codex (ChatGPT), Antigravity, OpenCode and Command Code plans. You can also [add any other provider](#add-any-other-provider), such as OpenRouter or Ollama.

[Set up](#set-up) · [Let your Claude set it up](#or-let-your-claude-set-it-up) · [Use it from your app](#use-it-from-your-app) · [Images and documents](#images-and-documents) · [Full agent mode](#full-agent-mode) · [Is it safe?](#is-it-safe) · [API](docs/API.md)

## How it works

![hari-runner running demo](https://raw.githubusercontent.com/imnakul/hari-runner/main/docs/assets/hari-runner.gif)

```
your app  →  hari-runner (your computer)  →  Claude Code / Codex / OpenCode / ...  →  your plan
```

hari-runner is a small program on your computer. Your app sends it a prompt, now or on a schedule. It runs the provider's own official tool, signed in as you, and hands back text or JSON. If your computer was asleep, your plan hit its limit, or you were signed out, it waits and tries again.

## Why use it

- **One bill instead of two.** An API charges for every request, on top of your subscription. hari-runner uses the subscription itself.
- **Get the full value of your plan.** For regular use, a plan usually includes much more AI than the same money buys through an API. Put the part you do not use to work.
- **Send images and documents too.** Photos, PDFs, Word, Excel, PowerPoint and text files.
- **Plug it into your product.** Connect it over HTTP, with the TypeScript client, or by changing the base URL in an app made for OpenAI.
- **Never pay by surprise.** In the default plan mode, API keys on your computer are ignored, and a job that would be billed to one is stopped.

### What you can build

- A post scheduler that writes your captions every morning
- An "Improve this text" button in your own app
- A nightly [agent](#full-agent-mode) that fixes failing tests in your project
- Chat apps and scripts made for OpenAI, now running on your Claude or ChatGPT plan

Your plan's normal limits and rules still apply. If you build something for other people, each of them uses their own plan on their own computer. See [Good to know](#good-to-know). API services that you add yourself, such as OpenRouter with a paid model, charge as usual.

## Set up

You need [Node.js](https://nodejs.org) 22.13 or newer, and a plan with at least one provider below. The commands are the same on Windows, macOS and Linux.

```bash
npm install -g hari-runner
```

If you get a permission error on macOS or Linux, [follow npm's fix](https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally) instead of using `sudo`. To update later, run the same command again.

Then sign in to the providers you want:

| Provider | Install | Sign in |
| --- | --- | --- |
| Claude | [Claude Code](https://claude.com/product/claude-code) | `hari-runner login claude` |
| Codex | `npm install -g @openai/codex` | `hari-runner login codex` |
| Antigravity | [Antigravity CLI](https://antigravity.google) 1.6 or newer | `hari-runner login antigravity` |
| OpenCode 1 (version 2 does not work yet) | `npm install -g opencode-ai@1` | `hari-runner login opencode` |
| Command Code | `npm install -g command-code` | `hari-runner login command-code` |
| OpenRouter, Ollama and others | [Add any other provider](#add-any-other-provider) | |

Check it, then start it:

```bash
hari-runner setup           # creates your settings and shows what is ready
hari-runner doctor --test   # sends one short prompt to each ready provider
hari-runner start           # keep this window open, or add --background
```

In a second window:

```bash
hari-runner ask "Write a caption about masala chai"
```

## Or let your Claude set it up

Paste this into Claude Code, or any other coding agent, on your own computer:

```text
Set up hari-runner on this computer for me. It lets my apps use the AI plan I already
pay for, with no API key and no extra API cost.

1. Run `npm install -g hari-runner`, unless I already have it.
2. Read https://github.com/imnakul/hari-runner/blob/main/docs/AI_SETUP.md and follow it step by step.
3. I will do every sign-in myself. Never ask me for a password, token or API key,
   and never open a provider's login files.
4. Finish by showing me one real answer from hari-runner, and tell me in plain words
   what works and what does not.

If I ask you to connect it to my app, use the "Connect an app" part of the same file.
```

## Add any other provider

```bash
hari-runner add              # lists everything it knows
hari-runner add openrouter   # asks for your key, then uses OpenRouter's free models
hari-runner add ollama --model <a model you downloaded>
```

It knows these by name:

- **Services with an API key:** OpenRouter, Groq, Gemini API, DeepSeek, Mistral, OpenAI API. These can cost money, unless you pick a free model.
- **Models on your own computer:** Ollama, LM Studio. No key needed.
- **Other coding agents with their own sign-in:** Gemini CLI, Cursor, Copilot, Qwen Code, Kimi and more.

Anything else works too, if it has an OpenAI-style API or speaks [ACP](https://agentclientprotocol.com):

```bash
hari-runner add my-service --url https://api.example.com/v1 --model some-model
hari-runner add my-agent --command "my-agent acp"
```

Restart hari-runner after adding one. Then use its name as `provider`, or make it the `defaultProvider` in the settings. `hari-runner remove <name>` takes it out again.

## Use it from your app

Every request needs your token. `hari-runner token` prints it. Keep it on your computer: put it in a `.env` file, never in web page code or git.

### Apps made for OpenAI

Many apps and libraries let you change the OpenAI address. Fill in:

| Setting | Value |
| --- | --- |
| Base URL | `http://127.0.0.1:4777/v1` |
| API key | the output of `hari-runner token` |
| Model | `claude`, `codex`, `opencode`, ... or with an exact model: `claude/sonnet` |

```ts
import OpenAI from "openai";

const ai = new OpenAI({ baseURL: "http://127.0.0.1:4777/v1", apiKey: process.env.HARI_RUNNER_TOKEN });
const chat = await ai.chat.completions.create({
  model: "claude",
  messages: [{ role: "user", content: "Write a caption about masala chai" }],
});
```

Chats, streaming, JSON output, images and files work. Your app's own tools (function calling) do not. [Details](docs/API.md#openai-style-api)

### Any language (HTTP)

```bash
curl http://127.0.0.1:4777/v1/generate \
  -H "Authorization: Bearer $HARI_RUNNER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"prompt": "Write a caption about masala chai"}'
```

On Windows, run this in Git Bash.

### Start and stop

```bash
hari-runner start --background   # no window needed
hari-runner stop
hari-runner startup on           # also start it when you sign in to your computer
```

In the background, its messages go to `~/.hari-runner/runner.log`.

### Browser extensions

1. In your manifest, add `"host_permissions": ["http://127.0.0.1/*"]`.
2. Run `hari-runner connect chrome-extension://<id>`, with the ID from `chrome://extensions`, then restart hari-runner. `disconnect` takes it back.
3. Call it from the background script, popup or side panel. A content script counts as the web page it runs on, so let it ask the background script.

Let the user paste the token into your extension's own settings. Never put it in the extension's code. A Firefox extension gets a different address on every computer.

An extension can also turn hari-runner on. `connect` registers a small starter with Chrome, Edge, Brave, Vivaldi and Chromium. With the `nativeMessaging` permission, the extension calls `chrome.runtime.sendNativeMessage("io.github.imnakul.hari_runner", {})` and gets `{"ok": true}`, or `{"ok": false, "message": "…"}`. The starter can only start hari-runner. It ignores what it is sent, and only the extensions you connected can call it.

### TypeScript

Add it to your app with `npm install hari-runner`, then:

```ts
import { createClient } from "hari-runner/client";

const ai = createClient({ token: process.env.HARI_RUNNER_TOKEN ?? "" });

// Get an answer now.
const { text } = await ai.generate({ prompt: "Write a caption about masala chai" });

// Get data in a fixed shape.
const post = await ai.generate({
  prompt: "Write an Instagram post about masala chai",
  schema: {
    type: "object",
    properties: { caption: { type: "string" }, hashtags: { type: "array", items: { type: "string" } } },
    required: ["caption", "hashtags"],
  },
});
console.log(post.json);

// Run once, later. Read the result whenever you like.
const job = await ai.createJob({
  prompt: "Write tomorrow's morning post",
  runAt: "2027-01-15T09:00:00+05:30",
  usefulForMinutes: 120,
  fallback: ["codex"],
});
const { status, result } = await ai.getJob(job.id);

// Run every weekday at 9:00.
await ai.createSchedule({
  name: "Morning post",
  cron: "0 9 * * 1-5",
  timezone: "Asia/Kolkata",
  usefulForMinutes: 120,
  request: { prompt: "Write today's morning post" },
});
```

All endpoints, fields and error codes are in [docs/API.md](docs/API.md).

## Images and documents

```bash
hari-runner ask "What is wrong with this bill?" --file bill.pdf --file receipt.jpg
```

From your app, add the content as base64:

```ts
const photo = await readFile("chai.jpg", "base64"); // from node:fs/promises
const { text } = await ai.generate({
  prompt: "Write a caption for this photo",
  attachments: [{ name: "chai.jpg", data: photo }],
});
```

This works in jobs, schedules, full agent mode and the OpenAI-style address too. Up to 20 files, 20 MB together.

| Provider | Images (PNG, JPEG, GIF, WebP) | PDF | Word, Excel, PowerPoint, text and code |
| --- | --- | --- | --- |
| Claude | Yes | Yes, with pictures and scans | As text |
| Codex | Yes | As text | As text |
| OpenCode, Antigravity, added services and agents | If the model can see images | As text | As text |
| Command Code | No | As text | As text |

"As text" means that hari-runner reads the words and tables out of the file, but not its pictures or layout. In Excel files, formulas show their last saved result.

Videos and sound do not work yet. For a video, send a few frames as images, and its transcript as text. The AI can look at images, but it cannot make them here.

## Full agent mode

Normally the AI can only write text. In full agent mode it can also read and change files, run commands and use the web, like it does in your terminal. This is off until you allow a folder:

```bash
hari-runner allow ~/projects/my-site
hari-runner ask "Fix the failing test" --folder ~/projects/my-site
```

On Windows, write the full path, such as `C:\projects\my-site`. If hari-runner was already running, restart it after `allow`.

From your app, add `agentFolder` to any request, job or schedule:

```ts
const { id } = await ai.createJob({ prompt: "Update the changelog", agentFolder: "/home/me/projects/my-site" });
const { status, result } = await ai.waitForJob(id);
console.log(result?.steps); // what the agent did, such as "Bash: npm test"
```

**Please read this first:**

- The agent never asks for permission. It can do everything your own user account can do.
- The folder is where it starts, not a wall around it. It can reach your other files and your other programs' sign-ins.
- Any app that has your hari-runner token can start an agent in an allowed folder.
- Never give an agent text from strangers, such as emails, comments or web pages. Hidden instructions in it could take over the agent.
- Use git, so that you can see and undo what it changed.

If an agent stops part-way, hari-runner never starts it again by itself, because doing the work twice could do harm. The job fails with `agent_stopped` and lists what was done, and you decide.

It works with Claude, Codex, Antigravity, OpenCode, Command Code and added coding agents. API services such as OpenRouter can only write text here. To use OpenRouter with an agent, connect it inside OpenCode.

## What happens when something goes wrong

| Situation | What hari-runner does |
| --- | --- |
| Your computer was off or asleep | Runs the job on wake if it is still useful. Otherwise marks it `missed`. |
| It was off for days | Runs only the newest run of each schedule, not all of them. |
| Your plan reached its limit | Waits for the reset time. Switches provider only if you listed a `fallback`. |
| You were signed out | Holds the jobs. They continue after `hari-runner login`. |
| An API key is also set on your computer | Ignores it and uses your plan. If a provider would still bill a key, the job is stopped. |
| The provider had a temporary error | Tries up to 3 times, then the fallback if you allowed one. |
| The JSON does not match your schema | Asks again. You never get JSON that does not match. |
| The AI declined the request | The job fails. It is not sent to another provider. |
| The runner crashed or was closed | Unfinished text jobs continue at the next start. |
| An agent stopped part-way | The job fails with `agent_stopped` and shows what was done. It is never repeated by itself. |
| Your app sent the same job twice | Runs it once, if you gave it an `idempotencyKey`. |

`usefulForMinutes` decides what "still useful" means. The default is 24 hours.

`generate` is different: your app is waiting, so it fails straight away on a limit or a missing sign-in and tells you when to try again.

## Settings

`~/.hari-runner/config.json` holds your settings. Restart hari-runner after a change.

| Setting | Default | Meaning |
| --- | --- | --- |
| `port` | `4777` | Where it listens |
| `defaultProvider` | `"claude"` | Used when a request names none |
| `fallback` | `[]` | Providers it may switch to when a request lists none |
| `allowedOrigins` | `[]` | Web pages and browser extensions that may call it, such as `["http://localhost:3000", "chrome-extension://<id>"]` |
| `maxConcurrent` | `2` | Jobs at once. Each provider runs one at a time |
| `agentFolders` | `[]` | Where a full agent may work. `hari-runner allow` adds to it |
| `keepJobsForDays` | `30` | When finished jobs are deleted |
| `providers.<id>.enabled` | `true` | Turn a provider off |
| `providers.<id>.model` | not set | Its default model |
| `providers.<id>.effort` | not set | How hard it thinks, such as `"low"` or `"high"`, for Claude, Codex and Command Code |
| `providers.<id>.path` | not set | Full path to its program, if it is not found |
| `providers.<id>.auth` | `"plan"` | `"api-key"` uses a paid key from `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` or `COMMAND_CODE_API_KEY`. For OpenCode, it lets through every key you have set |

### More than one Claude account

```bash
hari-runner add claude-work --claude --label "Claude - Work"
hari-runner login claude-work
```

Restart hari-runner, then use `claude-work` like any other provider. Each account has its own sign-in, kept by Claude Code in `~/.hari-runner/accounts`. hari-runner never changes accounts by itself, unless you list one as a `fallback`. `hari-runner remove claude-work` deletes that sign-in from this computer.

## Is it safe?

- It listens only on your own computer, and every request needs your token.
- It never reads, stores or sends your plan logins. Each provider's own tool handles that.
- An API key that you add with `hari-runner login` is saved in `~/.hari-runner/keys.json` and sent only to that service. To keep it out of that file, set it as an environment variable instead, such as `OPENROUTER_API_KEY`.
- Attachments are saved with their job, and deleted with it after `keepJobsForDays`. A document can hold hidden instructions for the AI, so in full agent mode only attach files you trust.
- Unless you use [full agent mode](#full-agent-mode), jobs can only write text. The AI sees only the files you attach. It cannot open others, run commands or browse the web. If it tries to use any tool, the job is stopped.
- Your settings, token, keys, prompts and answers stay in `~/.hari-runner`, readable only by your user account on macOS and Linux.

<details>
<summary>How tools are blocked for each provider</summary>

- **Claude:** every tool is switched off, and the job stops if any appears.
- **Codex:** shell, web and image tools are off. Newer models still see a file-edit tool, but Codex's read-only sandbox blocks it. Our tests check this with the real Codex.
- **Antigravity:** it has no switch to turn tools off. hari-runner denies every permission request, uses its sandbox, and stops the job at the first tool call it reports. For prompts that contain text from strangers, prefer Claude, Codex or OpenCode.
- **OpenCode:** the AI is offered no tools at all, whatever your own OpenCode settings say.
- **Command Code:** every tool is denied through its own rules, and the job stops at the first tool call it reports.
- **Added services:** they only ever get text, and have no tools here.
- **Added coding agents:** same as Antigravity, but without a sandbox. Do not give them text from strangers. They also see the API keys set on your computer, so check in their own settings which account they use.

</details>

## Good to know

- **It must be running.** Jobs run only while hari-runner is on. `hari-runner startup on` starts it with your computer.
- **It is for your own plan.** Plans are meant for normal personal use, so each provider runs one job at a time and schedules run at most every 5 minutes. Never share one login between people.
- **Check the rules before you launch a product on it.** Each customer would run it on their own computer with their own plan. You may not collect their logins or run it for them on your server. Read the current terms of [Anthropic](https://code.claude.com/docs/en/legal-and-compliance), OpenAI, Google or whichever provider you use first. They change.
- **Your prompts go to the provider you choose.** OpenCode and OpenRouter have free models whose makers may learn from what you send. Use a paid or local model for anything private.
- **Some tools keep a history.** Antigravity and added agents may keep prompts. Claude, Codex and Command Code are asked not to. For OpenCode, text jobs are deleted from its history afterwards, and agent jobs stay.

## Problems

| You see | Do this |
| --- | --- |
| `hari-runner is not running` | Run `hari-runner start --background` |
| `not installed`, but you have it | Put its full path in `providers.<id>.path` |
| `not signed in` | `hari-runner login <provider>` |
| `Unknown or switched-off provider` | Run `hari-runner add <name>`, then restart hari-runner |
| `Agents may not work in ... yet` | Run `hari-runner allow <folder>`, then restart hari-runner |
| `Port 4777 is already in use` | Change `port` in the settings |
| `Another hari-runner is already using this folder` | It is already running, in another window or in the background. `hari-runner stop` stops it |
| `403 forbidden` from a web page or extension | Run `hari-runner connect <address>` with the address shown in the message. Then restart hari-runner |

## Work on it

```bash
git clone https://github.com/imnakul/hari-runner.git
cd hari-runner
npm install
npm run check   # types, lint and tests
```

`npm run build` and then `npm link` make the `hari-runner` command use your copy. `npm install` also downloads Codex (about 420 MB) for the tests, which need no account and use none of your plan. To build in another provider, implement `Provider` in [src/providers/types.ts](src/providers/types.ts). To publish a new version, see [docs/RELEASING.md](docs/RELEASING.md).

## Licence

MIT. The Claude part is based on [MonoCode](https://github.com/hardbeat920/monocode). See [LICENSE](LICENSE) and [NOTICE](NOTICE). hari-runner is not made or endorsed by any of the providers.
