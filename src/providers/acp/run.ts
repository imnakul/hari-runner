import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { createAcpRuntime, createRuntimeStore } from "acpx/runtime";
import { RunnerError } from "../../errors.js";
import { createWorkFolder } from "../process.js";
import { composePrompt } from "../prompt.js";
import { describeStep } from "../steps.js";
import type { ProviderOutput, ProviderRequest, StepListener } from "../types.js";
import { errorInsideAnswer, toProviderError } from "./failures.js";

export type AcpLaunch = {
  provider: string;
  /** Program and arguments that start an ACP server on stdin/stdout. */
  argv: string[];
  /** Variables the agent must not see, such as API keys in plan mode. */
  blockedVariables: readonly string[];
};

/** Collects answer text. Agents may send several messages, and the last one is the answer. */
class AnswerCollector {
  private readonly messages = new Map<string, string>();
  private unlabelled = "";

  add(text: string, messageId: string | undefined): void {
    if (messageId === undefined) this.unlabelled += text;
    else this.messages.set(messageId, (this.messages.get(messageId) ?? "") + text);
  }

  /** Everything received, used to look for error markers. */
  everything(): string {
    return [this.unlabelled, ...this.messages.values()].join("\n");
  }

  answer(): string {
    const labelled = [...this.messages.values()].map((text) => text.trim()).filter((text) => text !== "");
    return labelled.at(-1) ?? this.unlabelled.trim();
  }
}

/**
 * Run one prompt through an ACP agent, using acpx for the protocol and process handling.
 *
 * Every request gets a new process. A text job runs in an empty folder: all permission requests are
 * denied, and if the agent starts any tool, the run is stopped and its output thrown away.
 * A full agent job runs in its own folder, with all permission requests allowed.
 */
export async function runAcpPrompt(
  launch: AcpLaunch,
  request: ProviderRequest,
  signal: AbortSignal,
  onStep: StepListener,
): Promise<ProviderOutput> {
  signal.throwIfAborted();
  const { provider } = launch;
  const folder = createWorkFolder();
  const isAgent = request.agentFolder !== undefined;
  const cwd = request.agentFolder ?? path.join(folder.dir, "work");
  const runtime = createAcpRuntime({
    cwd,
    sessionStore: createRuntimeStore({ stateDir: path.join(folder.dir, "state") }),
    agentRegistry: { resolve: () => [...launch.argv], list: () => [provider] },
    agentProcessEnvBlock: launch.blockedVariables,
    permissionMode: isAgent ? "approve-all" : "deny-all",
    nonInteractivePermissions: "deny",
    fs: isAgent,
    terminal: isAgent,
  });

  let onAbort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new RunnerError("cancelled", "Stopped."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

  const run = async (): Promise<ProviderOutput> => {
    if (!isAgent) await mkdir(cwd);
    const handle = await runtime.ensureSession({
      sessionKey: provider,
      agent: provider,
      mode: "oneshot",
      cwd,
      ...(request.model === undefined ? {} : { sessionOptions: { model: request.model } }),
    });
    const attachments = (request.files ?? []).map(({ type, data }) => ({ mediaType: type, data: data.toString("base64") }));
    const turn = runtime.startTurn({
      handle,
      text: composePrompt(request),
      ...(attachments.length === 0 ? {} : { attachments }),
      mode: "prompt",
      requestId: randomUUID(),
    });
    const collected = new AnswerCollector();
    const seenTools = new Set<string>();
    for await (const event of turn.events) {
      if (event.type === "tool_call" && isAgent) {
        // Agents report a tool several times while it runs. Only the first counts.
        if (event.toolCallId === undefined || !seenTools.has(event.toolCallId)) onStep(describeStep(event.title ?? event.kind ?? "tool"));
        if (event.toolCallId !== undefined) seenTools.add(event.toolCallId);
      } else if (event.type === "tool_call") {
        throw new RunnerError("tool_blocked", `The AI tried to use a tool${event.title ? ` (${event.title})` : ""}. Only text is allowed, so the job was stopped.`, { provider });
      }
      if (event.type === "text_delta" && event.stream !== "thought") collected.add(event.text, event.messageId);
    }
    const result = await turn.result;
    // Agents also stream error text as if it were an answer, so check the result before using any of it.
    if (result.status === "failed") throw toProviderError(provider, result.error);
    if (result.status === "cancelled") throw new RunnerError("provider_error", "The provider cancelled the request.", { provider });
    const hidden = errorInsideAnswer(provider, collected.everything());
    if (hidden) throw hidden;
    if (result.stopReason === "refusal") throw new RunnerError("refused", "The AI declined this request.", { provider });
    if (result.stopReason === "max_tokens") {
      throw new RunnerError("invalid_output", "The answer was cut off because it was too long.", { provider });
    }
    const text = collected.answer();
    if (text === "") throw new RunnerError("invalid_output", "The AI returned an empty answer.", { provider });
    return { text, ...(request.model === undefined ? {} : { model: request.model }), warnings: [] };
  };

  const running = run();
  try {
    return await Promise.race([running, aborted]);
  } catch (error) {
    throw toProviderError(provider, error);
  } finally {
    signal.removeEventListener("abort", onAbort);
    // After an abort the run settles later, once shutdown stops the agent. Nobody is waiting for it.
    running.catch(() => undefined);
    await runtime.shutdown().catch(() => undefined);
    folder.remove();
  }
}
