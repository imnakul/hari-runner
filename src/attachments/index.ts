import { createHash } from "node:crypto";
import { RunnerError } from "../errors.js";
import type { AttachmentInfo, AttachmentInput } from "../schemas.js";
import { detectType, kindOf } from "./detect.js";
import { toText, type Attachment } from "./text.js";

const MEGABYTE = 1024 * 1024;
const MAX_TOTAL_BYTES = 20 * MEGABYTE;
/** About 150,000 tokens. More than this fits into few models, and would use up a plan quickly. */
const MAX_TEXT_CHARS = 600_000;

/** What a provider can take as a file. Anything else is turned into text, except images. */
export type FileSupport = { images: boolean; pdfs: boolean };

export type AttachedFile = { info: AttachmentInfo; data: Buffer };

/** Decode and check the files of a new request. */
export function readAttachments(inputs: readonly AttachmentInput[]): AttachedFile[] {
  const files = inputs.map(({ name, data: text }) => {
    const base64 = text.replace(/^data:[^,]{0,200};base64,/, "");
    // Node skips characters that are not base64, so a file path or web address would pass for a file.
    if (/[^\w+/=\s-]/.test(base64)) throw new RunnerError("invalid_request", `${name}: data must be the file's content as base64.`);
    const data = Buffer.from(base64, "base64");
    return { info: { name, type: detectType(name, data), size: data.length, hash: createHash("sha256").update(data).digest("hex") }, data };
  });
  if (files.reduce((sum, { data }) => sum + data.length, 0) > MAX_TOTAL_BYTES) {
    throw new RunnerError("invalid_request", `The attachments are larger than ${MAX_TOTAL_BYTES / MEGABYTE} MB together.`);
  }
  return files;
}

export const hasImages = (files: readonly AttachmentInfo[] | undefined): boolean => files?.some((file) => kindOf(file.type) === "image") === true;

/** Split the files into those the provider takes as they are, and text to put in front of the prompt. */
export async function prepareAttachments(
  prompt: string,
  attachments: readonly Attachment[],
  support: FileSupport,
): Promise<{ prompt: string; files: Attachment[] }> {
  const staysFile = ({ type }: Attachment): boolean => {
    const kind = kindOf(type);
    return kind === "image" || (kind === "pdf" && support.pdfs);
  };
  const files = attachments.filter(staysFile);
  const documents: string[] = [];
  for (const file of attachments.filter((one) => !staysFile(one))) {
    documents.push(`Content of the attached file "${file.name}":\n${await toText(file)}`);
  }
  const text = [
    ...documents,
    ...(files.length === 0 ? [] : [`Attached files, in this order: ${files.map((file) => `"${file.name}"`).join(", ")}`]),
    prompt,
  ].join("\n\n");
  if (documents.length > 0 && text.length > MAX_TEXT_CHARS) {
    throw new RunnerError("invalid_request", `The attached documents have too much text (${text.length.toLocaleString("en")} characters, and ${MAX_TEXT_CHARS.toLocaleString("en")} is the most). Send only the part you need.`);
  }
  return { prompt: text, files };
}
