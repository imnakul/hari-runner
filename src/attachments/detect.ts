import { unzipSync } from "fflate";
import { RunnerError } from "../errors.js";

export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
const PDF_TYPE = "application/pdf";
const OFFICE_PREFIX = "application/vnd.openxmlformats-officedocument.";
export const WORD_TYPE = `${OFFICE_PREFIX}wordprocessingml.document`;
export const EXCEL_TYPE = `${OFFICE_PREFIX}spreadsheetml.sheet`;
export const POWERPOINT_TYPE = `${OFFICE_PREFIX}presentationml.presentation`;
const TEXT_TYPE = "text/plain";

/** The part that every file of that kind has inside its zip. */
const OFFICE_PARTS = new Map([
  ["word/document.xml", WORD_TYPE],
  ["xl/workbook.xml", EXCEL_TYPE],
  ["ppt/presentation.xml", POWERPOINT_TYPE],
]);

/** Office files are zips. A small one that unpacks to more than this is made to fill up the memory. */
const MAX_UNPACKED_BYTES = 200 * 1024 * 1024;

const SUPPORTED = "Supported are PNG, JPEG, GIF and WebP images, PDF, Word (.docx), Excel (.xlsx), PowerPoint (.pptx) and text files.";

export type FileKind = "image" | "pdf" | "document";

/** How a file reaches the AI. Everything that is not an image or a PDF is always turned into text. */
export function kindOf(type: string): FileKind {
  if (type.startsWith("image/")) return "image";
  return type === PDF_TYPE ? "pdf" : "document";
}

const startsWith = (data: Buffer, ...bytes: number[]): boolean => bytes.every((byte, index) => data[index] === byte);

function problem(name: string, text: string): RunnerError {
  return new RunnerError("invalid_request", `${name}: ${text}`);
}

/**
 * Find out what a file really is from its content, because names and declared types are often wrong.
 * Throws when the file cannot be used, so the caller hears about it before anything is sent.
 */
export function detectType(name: string, data: Buffer): string {
  if (data.length === 0) throw problem(name, "the file is empty.");
  const image = imageType(data);
  if (image !== undefined) {
    // An AI answers politely that it cannot see a half-downloaded image, which would look like success.
    if (!isComplete(image, data)) throw problem(name, "the image is damaged or not complete.");
    return image;
  }
  if (data.subarray(0, 1024).includes("%PDF-")) return PDF_TYPE;
  if (startsWith(data, 0x50, 0x4b, 0x03, 0x04)) return officeType(name, data);
  if (startsWith(data, 0xd0, 0xcf, 0x11, 0xe0)) throw problem(name, "this is an old or password-protected Office file. Save it as .docx, .xlsx or .pptx without a password.");
  if (decodeText(data) !== undefined) return TEXT_TYPE;
  throw problem(name, `this kind of file cannot be read. ${SUPPORTED}`);
}

function imageType(data: Buffer): (typeof IMAGE_TYPES)[number] | undefined {
  if (startsWith(data, 0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (startsWith(data, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (data.subarray(0, 4).equals(Buffer.from("GIF8"))) return "image/gif";
  if (data.subarray(0, 4).equals(Buffer.from("RIFF")) && data.subarray(8, 12).equals(Buffer.from("WEBP"))) return "image/webp";
  return undefined;
}

function isComplete(type: (typeof IMAGE_TYPES)[number], data: Buffer): boolean {
  switch (type) {
    case "image/png": return data.includes("IEND");
    case "image/jpeg": return data.includes(Buffer.from([0xff, 0xd9]));
    case "image/webp": return data.length >= data.readUInt32LE(4) + 8;
    case "image/gif": return data.length > 13;
  }
}

function officeType(name: string, data: Buffer): string {
  let type: string | undefined;
  let size = 0;
  try {
    unzipSync(data, {
      // Only looks at the list of contents. Nothing is unpacked.
      filter: (part) => {
        type ??= OFFICE_PARTS.get(part.name);
        size += part.originalSize;
        return false;
      },
    });
  } catch (error) {
    throw new RunnerError("invalid_request", `${name}: the file is damaged or not complete.`, { cause: error });
  }
  if (type === undefined) throw problem(name, `zip files cannot be read. ${SUPPORTED}`);
  if (size > MAX_UNPACKED_BYTES) throw problem(name, "the file is too large once unpacked.");
  return type;
}

/** The text of a file, or `undefined` if it is not text. */
export function decodeText(data: Buffer): string | undefined {
  const encoding = startsWith(data, 0xff, 0xfe) ? "utf-16le" : startsWith(data, 0xfe, 0xff) ? "utf-16be" : "utf-8";
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(data);
    return text.includes("\0") ? undefined : text;
  } catch {
    // Older Windows programs, and Excel's normal CSV export, still write this.
    const text = new TextDecoder("windows-1252").decode(data);
    return /[^\P{Cc}\t\n\r\f]/u.test(text) ? undefined : text;
  }
}
