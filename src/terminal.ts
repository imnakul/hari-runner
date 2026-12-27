import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

export const print = (text: string): void => { process.stdout.write(`${text}\n`); };
export const printError = (text: string): void => { process.stderr.write(`${text}\n`); };

/** Ask for a secret without showing it. Also reads it from a pipe. Empty when the user gives up. */
export async function askSecret(question: string): Promise<string> {
  const hidden = new Writable({ write: (_chunk, _encoding, done) => { done(); } });
  const reader = createInterface({ input: process.stdin, output: hidden, terminal: process.stdin.isTTY });
  process.stderr.write(question);
  try {
    // Ctrl+C or the end of the input closes the reader without an answer.
    const closed = new Promise<string>((resolve) => { reader.once("close", () => { resolve(""); }); });
    const line = new Promise<string>((resolve) => { reader.once("line", resolve); });
    return (await Promise.race([line, closed])).trim();
  } finally {
    reader.close();
    process.stderr.write("\n");
  }
}
