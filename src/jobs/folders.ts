import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { RunnerError } from "../errors.js";

/** Whether `inner` is `outer` itself or somewhere inside it. */
export function contains(outer: string, inner: string): boolean {
  const relative = path.relative(outer, inner);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** The folder's real location, with links resolved, so a link cannot lead out of an allowed folder. */
export function realFolder(folder: string): string | undefined {
  try {
    const real = realpathSync.native(folder);
    return statSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

/** Check that an agent may work in this folder, and return its real location. */
export function resolveAgentFolder(folder: string, allowed: readonly string[]): string {
  if (!path.isAbsolute(folder)) throw new RunnerError("invalid_request", "agentFolder must be a full path.");
  const real = realFolder(folder);
  if (real === undefined) throw new RunnerError("invalid_request", `agentFolder does not exist: ${folder}`);
  const isAllowed = allowed.some((entry) => {
    const root = realFolder(entry);
    return root !== undefined && contains(root, real);
  });
  if (!isAllowed) {
    throw new RunnerError("invalid_request", `Agents may not work in ${folder} yet. Run \`hari-runner allow "${folder}"\`, then restart hari-runner.`);
  }
  return real;
}
