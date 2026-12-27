import { strFromU8, unzipSync } from "fflate";
import readExcelFile from "read-excel-file/node";
import { extractText } from "unpdf";
import { errorMessage, RunnerError } from "../errors.js";
import { decodeText, EXCEL_TYPE, kindOf, POWERPOINT_TYPE, WORD_TYPE } from "./detect.js";

export type Attachment = { name: string; type: string; data: Buffer };

/** Turn a document into plain text, for the AI to read as part of the prompt. */
export async function toText({ name, type, data }: Attachment): Promise<string> {
  let text: string;
  try {
    text = (await extract(type, data)).trim();
  } catch (error) {
    throw new RunnerError("invalid_request", `${name}: the file could not be read (${errorMessage(error)}).`, { cause: error });
  }
  if (text !== "") return text;
  const help = kindOf(type) === "pdf" ? " It may be a scan. Claude can read scanned PDFs." : "";
  throw new RunnerError("invalid_request", `${name}: no text was found in the file.${help}`);
}

function extract(type: string, data: Buffer): Promise<string> | string {
  if (kindOf(type) === "pdf") return pdfText(data);
  switch (type) {
    case WORD_TYPE: return wordText(data);
    case POWERPOINT_TYPE: return slidesText(data);
    case EXCEL_TYPE: return sheetsText(data);
    default: return decodeText(data) ?? "";
  }
}

async function pdfText(data: Buffer): Promise<string> {
  // The reader takes over the memory it gets, so give it a copy.
  const { text } = await extractText(new Uint8Array(data), { mergePages: false });
  return text.map((page) => page.trim()).filter((page) => page !== "").join("\n\n");
}

async function sheetsText(data: Buffer): Promise<string> {
  const cell = (value: string | number | boolean | Date | null): string => {
    if (value === null) return "";
    const text = value instanceof Date ? value.toISOString().replace("T00:00:00.000Z", "") : String(value);
    return text.replace(/[\t\r\n]+/g, " ");
  };
  const sheets = await readExcelFile(data);
  return sheets
    .filter((sheet) => sheet.data.length > 0)
    .map((sheet) => `Sheet "${sheet.sheet}":\n${sheet.data.map((row) => row.map(cell).join("\t").trimEnd()).join("\n")}`)
    .join("\n\n");
}

function wordText(data: Buffer): string {
  const file = "word/document.xml";
  const parts = unzipSync(data, { filter: (part) => part.name === file });
  return xmlText(parts[file]);
}

function slidesText(data: Buffer): string {
  const slides = unzipSync(data, { filter: (part) => /^ppt\/slides\/slide\d+\.xml$/.test(part.name) });
  const numberOf = (name: string): number => Number(/\d+/.exec(name)?.[0]);
  return Object.keys(slides)
    .sort((one, other) => numberOf(one) - numberOf(other))
    .map((name) => ({ name, text: xmlText(slides[name]).trim() }))
    .filter(({ text }) => text !== "")
    .map(({ name, text }) => `Slide ${numberOf(name)}:\n${text}`)
    .join("\n\n");
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Word and PowerPoint use the same few tags for text, tabs, line breaks, paragraphs and table cells. */
function xmlText(part: Uint8Array | undefined): string {
  if (part === undefined) return "";
  // Text boxes are stored twice, the second time for old versions.
  const xml = strFromU8(part).replace(/<mc:Fallback>[\s\S]*?<\/mc:Fallback>/g, "");
  let text = "";
  for (const [tag, content] of xml.matchAll(/<(?:w|a):t(?:\s[^>]*)?>([^<]*)<\/(?:w|a):t>|<(?:w:tab|w:br|a:br|w:cr)(?:\s[^>]*)?\/>|<\/(?:w|a):(?:p|tc|tr)>/g)) {
    if (content !== undefined) text += content;
    else if (tag.startsWith("<w:tab")) text += "\t";
    // A cell ends with a paragraph. Keep the cells of a row on one line.
    else if (tag.endsWith(":tc>")) text = `${text.trimEnd()}\t`;
    else text += "\n";
  }
  return text.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (whole, hex: string | undefined, decimal: string | undefined, name: string | undefined) => {
    if (name !== undefined) return ENTITIES[name] ?? whole;
    const code = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}
