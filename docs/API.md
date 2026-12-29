# hari-runner API

Everything here runs on the AI plan you already pay for, not on a paid API. New here? Start with the [README](../README.md).

Address: `http://127.0.0.1:4777`. Send and receive JSON. Every request except `/v1/health` needs this header:

```
Authorization: Bearer <output of `hari-runner token`>
```

| Request | What it does |
| --- | --- |
| `GET /v1/health` | Is it running? Needs no token |
| `GET /v1/providers` | Shows what is installed, signed in or on hold |
| `GET /v1/providers/:id/models` | The models it offers: `{"models": [{"id", "label", "efforts"}], "model", "effort"}`. The last two are your defaults, or `null`. `efforts` is empty when it cannot be chosen, and `models` when the tool gives no list. A model may also have `free: true`, when its tool says it costs nothing, and `usual: true`, when it is used if nobody names one |
| `POST /v1/providers/:id/resume` | Tries a provider that is on hold again now |
| `POST /v1/generate` | Runs a prompt and waits for the answer |
| `POST /v1/chat/completions` | The same in OpenAI's format. See [below](#openai-style-api) |
| `GET /v1/models` | Lists the names you can use as `model` there |
| `POST /v1/jobs` | Creates a job, for now or later |
| `GET /v1/jobs?status=queued&limit=50` | Lists jobs, newest first. Both filters are optional, and `limit` goes up to 200 |
| `GET /v1/jobs/:id` | Shows one job |
| `POST /v1/jobs/:id/cancel` | Cancels a waiting or running job |
| `POST /v1/jobs/:id/retry` | Runs a failed, missed or cancelled job again |
| `POST /v1/schedules` | Creates a repeating job |
| `GET /v1/schedules` | Lists schedules |
| `PATCH /v1/schedules/:id` | Pauses or resumes: `{"enabled": false}` |
| `DELETE /v1/schedules/:id` | Deletes a schedule and cancels its unfinished jobs |
| `GET /v1/startup` | Does it start when you sign in to your computer? `{"enabled": true}` |
| `PATCH /v1/startup` | Turns that on or off: `{"enabled": false}` |
| `POST /v1/stop` | Stops hari-runner. Unfinished jobs continue next time |

The last three give 404 when hari-runner is running inside another app.

## Request fields

For `generate`, `jobs`, and `request` inside a schedule. Unknown fields are refused, so typing mistakes do not go unnoticed.

| Field | Meaning |
| --- | --- |
| `prompt` | Required. Up to 200,000 characters |
| `system` | Standing instructions, such as tone or language |
| `provider` | `claude`, `codex`, `antigravity`, `opencode`, `command-code`, or one you added. Default: `defaultProvider` in the settings |
| `fallback` | Providers it may switch to, in order. Default: `fallback` in the settings |
| `model` | Model name for `provider`. Fallback providers use their own default |
| `effort` | How hard it should think, such as `"low"` or `"high"`. Only for `provider`, not for fallbacks. See `/v1/providers/:id/models` for what a model takes. A provider without this setting ignores it and adds a warning |
| `schema` | JSON Schema with `"type": "object"`, up to 6,000 characters. The answer is checked against it |
| `agentFolder` | Turns on full agent mode in this folder. A full path, inside a folder allowed with `hari-runner allow` |
| `attachments` | Images and documents. See [below](#attachments) |
| `timeoutSeconds` | 10 to 7200. Default: 180, or 1800 with `agentFolder` |

Only for `jobs`:

| Field | Meaning |
| --- | --- |
| `runAt` | Date and time with an offset, such as `2027-01-15T09:00:00+05:30`. Default: now |
| `usefulForMinutes` | How long after `runAt` the answer is still worth having. Default: 1440 (24 hours) |
| `idempotencyKey` | The same key returns the first job instead of making another |

For `schedules`: `name`, `cron` (five parts, at most once every 5 minutes), `timezone` (such as `Asia/Kolkata`, default: this computer's), `usefulForMinutes`, and `request`.

## Attachments

```json
{
  "prompt": "Write a caption for this photo",
  "attachments": [{ "name": "chai.jpg", "data": "<the file's content as base64, or a data URL>" }]
}
```

- Up to 20 files, 20 MB together. `name` is shown to the AI, so the prompt can refer to it.
- Works with PNG, JPEG, GIF and WebP images, PDF, Word (`.docx`), Excel (`.xlsx`), PowerPoint (`.pptx`) and any text file. The type is recognised from the content, not the name.
- Each provider gets a file as it is if it can, and otherwise as text. The [README](../README.md#images-and-documents) shows which. Text from documents may add up to 600,000 characters.
- `images` in `GET /v1/providers` is `false` when a provider cannot take images. Sending it one gives `invalid_request`. For the others, it still depends on the model.
- Jobs and schedules show `name`, `type`, `size` and `hash` for each file, not its content. The content is kept as long as the job or schedule.

## Answer from `generate`

```json
{
  "text": "{\"caption\":\"Chai first.\"}",
  "json": { "caption": "Chai first." },
  "provider": "claude",
  "model": "<name of the model used>",
  "warnings": [],
  "jobId": "98119858-2f75-4809-88a9-a4b794ec5826"
}
```

`json` is there only when you sent a `schema`, and `steps` (a list such as `["Bash: npm test"]`) only with `agentFolder`. `warnings` tells you, for example, that Claude used paid extra usage. If your app closes the connection, the job is cancelled.

Many HTTP clients give up after about 5 minutes. For long work, such as an agent, create a job and read it later.

## Full agent mode

With `agentFolder`, the AI may change files, run commands and use the web without asking. Read the [warning in the README](../README.md#full-agent-mode) first.

- Two agents never work in the same folder at the same time, or in a folder inside it. The second one waits.
- Services with an OpenAI-style API can only write text. Naming one together with `agentFolder` gives `invalid_request`.
- Problems before the agent has done anything, such as a missing sign-in, are handled as usual: wait, retry or fall back.
- Once it has done something, or when it was cut off, the job is never repeated by itself. It ends as `failed` with `agent_stopped`, and `error.steps` lists what was done. Check the folder, then retry the job if you want to.

## OpenAI-style API

Base URL: `http://127.0.0.1:4777/v1`. API key: the output of `hari-runner token`.

| Part of the request | What happens |
| --- | --- |
| `model` | `claude` uses that provider with its usual model, `claude/sonnet` an exact one. `default` uses `defaultProvider`. An unknown name gives 404 `model_not_found` |
| `messages` | Text, `image_url` with a data URL, and `file` with `file_data`. Web addresses and uploaded files (`file_id`) are refused. `system` and `developer` messages become the instructions |
| `response_format` | `json_object` and `json_schema` work. The answer is checked, and `content` holds only the JSON |
| `reasoning_effort` | The same as `effort` above. `none` and `minimal` count as `low` |
| `stream` | Works. Claude's text arrives while it is being written. Other providers, agent jobs and JSON answers arrive in one piece at the end |
| `agentFolder`, `fallback`, `timeoutSeconds` | hari-runner's own fields, as above |
| `temperature`, `max_tokens`, `stop`, `seed` and similar | Accepted, but have no effect. The coding tools have no such settings |
| `tools`, audio, `n` above 1 | Refused with 400 |

The answer has an extra `hari_runner` part with `provider`, `jobId`, `warnings` and `steps`. There is no `usage`, because the tools do not all report it. Only chat completions exist: no embeddings, and no Responses API.

Errors have the same codes and statuses as below. When a stream has already started, the error arrives as an event inside it. Once some of the text has been sent, a failed answer is not tried again, so you never get the same text twice.

## A job

| Field | Meaning |
| --- | --- |
| `status` | `queued`, `running`, `succeeded`, `failed`, `missed` or `cancelled` |
| `waitingFor` | `limit`, `login` or `null`. Explains why a queued job is waiting |
| `nextAttemptAt` | When it will be tried next |
| `usefulUntil` | After this time it becomes `missed` |
| `attempts` | Failed attempts so far. Waiting for a limit or sign-in does not count |
| `result` | Same as the `generate` answer, without `jobId` |
| `error` | The last problem: `code`, `message`, and sometimes `provider`, `resetAt` and `steps` |
| `scheduleId`, `request`, `runAt`, `createdAt`, `startedAt`, `finishedAt` | Where the job came from, and its times |

A schedule also shows `nextRunAt`, `lastRunAt` and `skippedRuns`. A run is skipped when the previous one is unfinished, or when the computer was off for several runs.

## Errors

```json
{ "error": { "code": "limit_reached", "message": "The plan limit has been reached.", "provider": "claude", "resetAt": "2027-01-15T06:30:00.000Z" } }
```

| Code | HTTP | Meaning | What your app can do |
| --- | --- | --- | --- |
| `invalid_request` | 400 or 413 | Something in the request is wrong | Fix it. `message` names the field |
| `unauthorized` | 401 | Missing or wrong token | Use the output of `hari-runner token` |
| `forbidden` | 403 | Unknown web page, browser extension or host name | Add its address to `allowedOrigins`, then restart hari-runner |
| `not_found` | 404 | No such job, schedule, provider or address | |
| `limit_reached` | 429 | The plan is at its limit | Wait until `resetAt`, or for the `Retry-After` seconds |
| `login_required` | 503 | Not signed in | Ask the user to run `hari-runner login <provider>` |
| `not_installed` | 503 | The provider's tool is missing or too old | Show `message` |
| `billing_mismatch` | 503 | The job would be billed somewhere other than the chosen place, so it was stopped | Show `message` |
| `model_unavailable` | 422 | The model does not exist or is not on this plan | Choose another model |
| `refused` | 422 | The AI declined | Change the prompt |
| `tool_blocked` | 502 | The AI tried to use a tool | Ask for text only in the prompt, or use `agentFolder` |
| `agent_stopped` | 422 | An agent stopped part-way. `steps` lists what it did | Check the folder, then retry |
| `model_not_found` | 404 | OpenAI-style API only: no such provider | Use a name from `GET /v1/models` |
| `invalid_output` | 502 | The answer was empty, cut off or did not match the schema | Try again, or simplify the schema |
| `timeout` | 504 | No answer in time | Raise `timeoutSeconds` |
| `provider_error` | 502 | A problem at the provider | Try again later |
| `cancelled` | 409 | The job was cancelled | |
| `missed` | 503 | The job was not run while it was still useful | Retry it if you still need it |
| `internal_error` | 500 | A bug or a full disk | Look at the hari-runner window |

Your app can also see `missed` and `cancelled` as an `error.code` inside a job.
