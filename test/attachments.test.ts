import { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { detectType } from "../src/attachments/detect.js";
import { toText } from "../src/attachments/text.js";
import type { AttachmentInput } from "../src/schemas.js";
import { fakeProvider, harness, HOUR, PNG, tempFolder } from "./helpers.js";

/** Made with python-docx, openpyxl, python-pptx and reportlab. */
const sample = (name: string): Buffer => readFileSync(path.join(import.meta.dirname, "fixtures", "files", name));
const textOf = (name: string, data = sample(name)): Promise<string> => toText({ name, type: detectType(name, data), data });
const attach = (name: string, data: Buffer | string): AttachmentInput => ({ name, data: Buffer.from(data).toString("base64") });
const photo = attach("photo.png", PNG);

describe("reading documents", () => {
  it("reads Word text, tabs, tables and other scripts", async () => {
    expect(await textOf("plan.docx")).toBe("Chai plan\nTea & milk <fresh>\tनमस्ते 😀\nItem\tPrice\t\nMasala\t₹40");
  });

  it("reads every Excel sheet, with dates as dates", async () => {
    expect(await textOf("sales.xlsx")).toBe('Sheet "Sales":\nDay\tCups\tOpen\n2026-01-05\t42\ttrue\nTotal\n\nSheet "Notes":\n\n\ttwo lines');
  });

  it("reads PowerPoint slides in their order", async () => {
    const slides = (await textOf("slides.pptx")).split("\n\n");
    expect(slides).toHaveLength(11);
    expect(slides[1]).toBe("Slide 2:\nTitle 2\nFirst\nSecond");
    expect(slides[10]).toMatch(/^Slide 11:/);
  });

  it("reads PDF pages, and explains a scan", async () => {
    expect(await textOf("note.pdf")).toBe("The code word is mango.\n\nPage two.");
    await expect(textOf("scan.pdf")).rejects.toMatchObject({ code: "invalid_request", message: /may be a scan/ });
  });

  it.each([
    ["UTF-8", Buffer.from("café ₹")],
    ["UTF-16", Buffer.from("\ufeffcafé ₹", "utf16le")],
  ])("reads %s text", async (_name, data) => {
    expect(await textOf("a.txt", data)).toBe("café ₹");
  });

  it("reads text from older Windows programs", async () => {
    expect(await textOf("a.csv", Buffer.from("caf\u00e9;5", "latin1"))).toBe("café;5");
  });
});

describe("recognising files", () => {
  it("goes by the content, not the name", () => {
    expect(detectType("photo.txt", PNG)).toBe("image/png");
  });

  it.each([
    ["an empty file", Buffer.alloc(0), /empty/],
    ["half an image", PNG.subarray(0, 40), /not complete/],
    ["half a document", sample("plan.docx").subarray(0, 9_000), /damaged/],
    ["an old Office file", Buffer.from("d0cf11e0a1b11ae1", "hex"), /Save it as \.docx/],
    ["a normal zip", Buffer.from(zipSync({ "a.txt": new Uint8Array(3) })), /zip files/],
    ["a small zip that unpacks to a huge file", Buffer.from(zipSync({ "word/document.xml": new Uint8Array(201 * 1024 * 1024) }, { level: 1 })), /too large/],
    ["a video", Buffer.from("00000020667479706d703432000000006d703432", "hex"), /cannot be read/],
  ])("refuses %s", (_name, data, message) => {
    expect(() => detectType("file", data)).toThrow(message);
  });
});

describe("jobs with attachments", () => {
  it("gives images as files and documents as text", async () => {
    const claude = fakeProvider("claude");
    const { engine, settle } = harness([claude]);
    const { job } = engine.createJob({ prompt: "Compare them", attachments: [photo, attach("menu.txt", "Chai 20")] });
    await settle();
    expect(claude.calls).toEqual([
      {
        prompt: 'Content of the attached file "menu.txt":\nChai 20\n\nAttached files, in this order: "photo.png"\n\nCompare them',
        files: [{ name: "photo.png", type: "image/png", data: PNG }],
      },
    ]);
    const saved = engine.getJob(job.id);
    expect(saved?.request.attachments?.[0]).toMatchObject({ name: "photo.png", type: "image/png", size: PNG.length });
    expect(JSON.stringify(saved)).not.toContain(photo.data);
  });

  it("gives a PDF as it is only to a provider that can read one", async () => {
    const claude = { ...fakeProvider("claude"), files: { images: true, pdfs: true } };
    const codex = fakeProvider("codex");
    const { engine, settle } = harness([claude, codex]);
    const request = { prompt: "Read", attachments: [attach("note.pdf", sample("note.pdf"))] };
    engine.createJob(request);
    engine.createJob({ ...request, provider: "codex" });
    await settle();
    await expect.poll(() => codex.calls.length).toBe(1);
    expect(claude.calls[0]?.files?.[0]?.type).toBe("application/pdf");
    expect(codex.calls[0]?.files).toBeUndefined();
    expect(codex.calls[0]?.prompt).toContain("The code word is mango.");
  });

  it("refuses images for a provider that cannot see them, and skips it as a usual fallback", () => {
    const blind = { ...fakeProvider("blind"), files: { images: false, pdfs: false } };
    const { engine } = harness([fakeProvider("claude"), blind], { config: { fallback: ["blind"] } });
    expect(() => engine.createJob({ prompt: "hi", provider: "blind", attachments: [photo] })).toThrow(/blind cannot look at images/);
    expect(() => engine.createJob({ prompt: "hi", attachments: [photo] })).not.toThrow();
  });

  it.each([
    ["a path in place of the content", [{ name: "a.png", data: "C:\\photos\\a.png" }], /as base64/],
    ["too much together", [attach("a.txt", Buffer.alloc(11 * 1024 * 1024, "a")), attach("b.txt", Buffer.alloc(11 * 1024 * 1024, "a"))], /20 MB/],
  ])("refuses %s", (_name, attachments, message) => {
    const { engine } = harness([fakeProvider("claude")]);
    expect(() => engine.createJob({ prompt: "hi", attachments })).toThrow(message);
  });

  it("refuses a document that no model could take in one go", async () => {
    const { engine, settle } = harness([fakeProvider("claude")]);
    const { job } = engine.createJob({ prompt: "hi", attachments: [attach("long.txt", "a".repeat(700_000))] });
    await settle();
    expect(engine.getJob(job.id)).toMatchObject({ status: "failed", error: { code: "invalid_request", message: /too much text/ } });
  });

  it("knows a repeated request by its files", () => {
    const { engine } = harness([fakeProvider("claude")]);
    const request = { prompt: "hi", idempotencyKey: "post-1", attachments: [photo] };
    expect(engine.createJob(request).created).toBe(true);
    expect(engine.createJob(request).created).toBe(false);
    expect(() => engine.createJob({ ...request, attachments: [attach("photo.png", "other")] })).toThrow(/different request/);
  });

  it("keeps files for as long as a job or schedule needs them", async () => {
    const claude = fakeProvider("claude");
    const { engine, store, advance } = harness([claude], { config: { keepJobsForDays: 1 } });
    engine.createSchedule({ name: "Daily", cron: "0 9 * * *", timezone: "UTC", request: { prompt: "Describe", attachments: [photo] } });
    const { job } = engine.createJob({ prompt: "once", attachments: [attach("a.txt", "once")] });
    const [once] = engine.getJob(job.id)?.request.attachments ?? [];
    expect(store.readFile(once?.hash ?? "")).toBeDefined();
    await advance(HOUR);
    await advance(48 * HOUR);
    expect(claude.calls.filter((call) => call.files?.[0]?.data.equals(PNG))).toHaveLength(2);
    expect(store.readFile(once?.hash ?? "")).toBeUndefined();
  });

  it("opens a database from before attachments, and keeps its jobs", async () => {
    const database = path.join(tempFolder(), "jobs.db");
    const before = harness([fakeProvider("claude")], { database });
    const { job } = before.engine.createJob({ prompt: "old" });
    await before.settle();
    before.store.close();
    const file = new DatabaseSync(database);
    file.exec("DROP TABLE files; PRAGMA user_version = 1;");
    file.close();
    const after = harness([fakeProvider("claude")], { database });
    expect(after.engine.getJob(job.id)?.request.prompt).toBe("old");
    expect(() => after.engine.createJob({ prompt: "new", attachments: [photo] })).not.toThrow();
    await after.settle();
    after.store.close();
  });
});
