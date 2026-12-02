import JSZip from "jszip";
import { AppError } from "@/server/errors";

/**
 * Meeting materials (spec 5.2): an uploaded .md / .txt / .docx / .pptx becomes plain markdown. Uploads are hostile:
 * a docx/pptx zip is checked before anything is inflated (entry count, declared sizes) and then inflated once with a
 * running byte cap, so an entry that lies about its size stops at the cap. The result is plain text: it is never
 * rendered as HTML.
 */
export type MaterialFormat = "md" | "txt" | "docx" | "pptx";

export const ZIP_MAX_ENTRIES = 2_000;
export const ZIP_MAX_UNZIPPED_BYTES = 60_000_000;
/**
 * Inflated size allowed for the text XML: all `word/*.xml` of a docx (what mammoth parses: about 50 bytes of memory
 * per XML byte), and the slide and notes XML of a pptx. A second guard after the text count.
 */
export const TEXT_XML_MAX_BYTES = 20_000_000;
/** Converted text allowed per meeting (re-exported by materials.ts); a single file over it is refused early. */
export const MATERIAL_MAX_TOTAL_CHARS = 100_000;
export const MATERIAL_TOO_LONG_MESSAGE = "자료 글자 수가 너무 많아요 (회의당 10만 자)";
const tooLong = () => new AppError("VALIDATION", MATERIAL_TOO_LONG_MESSAGE);

const UNSUPPORTED_MESSAGE = "마크다운·txt·docx·pptx만 올릴 수 있어요";
const UNREADABLE_MESSAGE = "파일을 읽을 수 없어요";
const EMPTY_MESSAGE = "글이 없는 파일이에요";
const unreadable = () => new AppError("VALIDATION", UNREADABLE_MESSAGE);

/** The material format of a file name (extension, any case); null for anything else. */
export function materialFormatOf(name: string): MaterialFormat | null {
  const ext = /\.([A-Za-z0-9]+)$/.exec(name.trim())?.[1]?.toLowerCase();
  return ext === "md" || ext === "txt" || ext === "docx" || ext === "pptx" ? ext : null;
}

/** UTF-8 first (strict), then CP949 / EUC-KR; a UTF-8 BOM is dropped. */
function decodeText(bytes: Uint8Array): string {
  const body = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return new TextDecoder("euc-kr").decode(body);
  }
}

/**
 * Line endings to \n, control characters other than tab and newline removed (Postgres text rejects NUL), trailing
 * spaces cut, runs of blank lines collapsed to one, trimmed.
 */
function tidy(s: string): string {
  return s
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const codePoint = (n: number) =>
  Number.isSafeInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "";

/** Numeric and the five XML entities; `&amp;` last so `&amp;lt;` stays `&lt;`. Out-of-range numbers are dropped. */
export function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]{1,8});/gi, (_, h: string) => codePoint(parseInt(h, 16)))
    .replace(/&#(\d{1,10});/g, (_, d: string) => codePoint(Number(d)))
    .replace(/&#[x\d][0-9a-f]*;/gi, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** mammoth's HTML to markdown: h1–h6 → #, li → "- ", p and br → line breaks, every other tag stripped. */
export function htmlToMarkdown(html: string): string {
  const text = html
    .replace(/<h([1-6])\b[^>]*>/gi, (_, n: string) => `\n\n${"#".repeat(Number(n))} `)
    .replace(/<\/h[1-6]\s*>/gi, "\n\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<br\b[^>]*>/gi, "\n")
    .replace(/<\/?(p|ul|ol|table|tr)\b[^>]*>/gi, "\n\n")
    .replace(/<[^>]*>/g, "");
  return tidy(
    decodeEntities(text)
      .split("\n")
      .map((l) => l.trim())
      .join("\n"),
  );
}

/** Declared uncompressed size of one entry; dirs and empty entries (JSZip keeps no compressed object) are 0. */
function declaredSize(f: JSZip.JSZipObject): number | null {
  if (f.dir) return 0;
  const data = (f as unknown as { _data?: { uncompressedSize?: unknown; then?: unknown } })._data;
  if (typeof data?.uncompressedSize === "number") return data.uncompressedSize;
  // a loaded zip replaces only a zero-length entry with plain (promised) content
  if (typeof data?.then === "function") return 0;
  return null;
}

/**
 * Entry count and the sum of the declared uncompressed sizes, read from the central directory before anything is
 * inflated. An entry of unknown size counts as over the limit. Throws VALIDATION 「파일을 읽을 수 없어요」.
 */
export function checkZipLimits(zip: JSZip, limits = { entries: ZIP_MAX_ENTRIES, bytes: ZIP_MAX_UNZIPPED_BYTES }): void {
  const files = Object.values(zip.files);
  if (files.length > limits.entries) throw unreadable();
  let total = 0;
  for (const f of files) {
    const size = declaredSize(f);
    if (size === null) throw unreadable();
    total += size;
    if (total > limits.bytes) throw unreadable();
  }
}

/** JSZip's chunked reader of one entry (`internalStream`, not in its typings). */
type EntryStream = {
  on(event: "data", f: (chunk: Uint8Array) => void): EntryStream;
  on(event: "error" | "end", f: () => void): EntryStream;
  pause(): EntryStream;
  resume(): EntryStream;
};
const entryStream = (f: JSZip.JSZipObject): EntryStream =>
  (f as unknown as { internalStream(type: "uint8array"): EntryStream }).internalStream("uint8array");

/**
 * Inflates every entry once, counting bytes as they come, and stops at the first entry that outgrows its declared
 * size (JSZip itself checks the size only after inflating it all) or at `max` in total; the check runs per inflated
 * chunk, so it overshoots by at most what one 16 KB compressed chunk inflates to. After this, mammoth and the
 * pptx reader only inflate what was already measured.
 */
export async function checkInflatedSizes(zip: JSZip, max = ZIP_MAX_UNZIPPED_BYTES): Promise<void> {
  let total = 0;
  for (const f of Object.values(zip.files)) {
    if (f.dir) continue;
    const declared = declaredSize(f) ?? 0;
    await new Promise<void>((resolve, reject) => {
      let entry = 0;
      let settled = false;
      const stop = (e?: AppError) => {
        if (settled) return;
        settled = true;
        if (e) reject(e);
        else resolve();
      };
      const s = entryStream(f);
      s.on("data", (chunk) => {
        if (settled) return;
        entry += chunk.length;
        total += chunk.length;
        if (entry > declared || total > max) {
          s.pause();
          stop(unreadable());
        }
      })
        .on("error", () => stop(unreadable()))
        .on("end", () => stop())
        .resume();
    });
  }
}

async function loadZip(bytes: Uint8Array): Promise<JSZip> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw unreadable();
  }
  checkZipLimits(zip);
  await checkInflatedSizes(zip);
  return zip;
}

/** Total size of the entries whose names pass `pick` (declared sizes, which checkInflatedSizes has held them to). */
function sizeOf(zip: JSZip, pick: (name: string) => boolean): number {
  return Object.values(zip.files).reduce((s, f) => s + (pick(f.name) ? (declaredSize(f) ?? Infinity) : 0), 0);
}

/** Characters inside `<w:t>` elements, counted with the linear tokenizer. */
function wordTextLength(xml: string): number {
  let n = 0;
  let inText = false;
  for (const t of xmlTokens(xml)) {
    if ("text" in t) {
      if (inText) n += [...decodeEntities(t.text)].length;
    } else if (t.tag === "w:t") inText = !t.close && !t.self;
  }
  return n;
}

/** The parts of a docx whose text mammoth writes out. */
const DOCX_TEXT_PARTS = ["word/document.xml", "word/footnotes.xml", "word/endnotes.xml", "word/comments.xml"];

async function docxToMarkdown(bytes: Uint8Array, maxChars: number): Promise<string> {
  const zip = await loadZip(bytes);
  // mammoth builds a DOM of every word/*.xml (gigabytes for tens of MB of XML): too much text is refused before it
  // runs, by size and then by the text actually in the document
  if (sizeOf(zip, (n) => /^word\/[^/]+\.xml$/.test(n)) > TEXT_XML_MAX_BYTES) throw tooLong();
  let chars = 0;
  for (const part of DOCX_TEXT_PARTS) {
    const xml = await zip.file(part)?.async("string");
    if (xml) chars += wordTextLength(xml);
    if (chars > maxChars) throw tooLong();
  }
  const { default: mammoth } = await import("mammoth");
  let html: string;
  try {
    const r = await mammoth.convertToHtml(
      { buffer: Buffer.from(bytes) },
      {
        // images are never read (nothing is inlined as base64) and linked files never opened
        convertImage: mammoth.images.imgElement(async () => ({ src: "" })),
        externalFileAccess: false,
      },
    );
    html = r.value;
  } catch {
    throw unreadable();
  }
  return htmlToMarkdown(html);
}

/**
 * XML as a flat list of tags (`name`, closing / self-closing) and texts, in one linear pass. Hand-written XML in a
 * hostile file must not make a pattern backtrack: every token ends at the next `<`, and a `<` that starts no tag is
 * skipped.
 */
type XmlToken = { tag: string; close: boolean; self: boolean; raw: string } | { text: string };
function* xmlTokens(xml: string): Generator<XmlToken> {
  for (const m of xml.matchAll(/<(\/?)([A-Za-z][\w:.-]*)(?:\s[^<>]*)?\/?>|[^<]+|</g)) {
    if (m[2] !== undefined) yield { tag: m[2], close: m[1] === "/", self: m[0].endsWith("/>"), raw: m[0] };
    else if (m[0] !== "<") yield { text: m[0] };
  }
}

/** `<a:t>` texts joined per `<a:p>` paragraph; empty paragraphs dropped. */
function paragraphs(xml: string): string[] {
  const out: string[] = [];
  let para: string[] | null = null;
  let inText = false;
  for (const t of xmlTokens(xml)) {
    if ("text" in t) {
      if (para && inText) para.push(t.text);
    } else if (t.tag === "a:p") {
      if (t.close && para) {
        const line = tidy(decodeEntities(para.join("")).replace(/\s*\n\s*/g, " "));
        if (line) out.push(line);
      }
      para = !t.close && !t.self ? [] : null;
    } else if (t.tag === "a:t") {
      inText = !t.close && !t.self;
    }
  }
  return out;
}

const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];

/** The notes slide a slide links to (its .rels), as a zip path. */
async function notesPathOf(zip: JSZip, slideNo: number): Promise<string | null> {
  const rels = await zip.file(`ppt/slides/_rels/slide${slideNo}.xml.rels`)?.async("string");
  if (!rels) return null;
  for (const t of xmlTokens(rels)) {
    if ("text" in t || t.tag !== "Relationship" || t.close) continue;
    if (!attr(t.raw, "Type")?.endsWith("/notesSlide")) continue;
    const target = attr(t.raw, "Target");
    if (!target) continue;
    const parts = ["ppt", "slides"];
    for (const seg of target.split("/")) {
      if (seg === "..") parts.pop();
      else if (seg && seg !== ".") parts.push(seg);
    }
    return target.startsWith("/") ? target.slice(1) : parts.join("/");
  }
  return null;
}

async function pptxToMarkdown(bytes: Uint8Array, maxChars: number): Promise<string> {
  const zip = await loadZip(bytes);
  if (sizeOf(zip, (n) => /^ppt\/(slides\/slide|notesSlides\/notesSlide)\d+\.xml$/.test(n)) > TEXT_XML_MAX_BYTES) throw tooLong();
  let chars = 0;
  const slides = Object.keys(zip.files)
    .map((n) => ({ n, no: Number(/^ppt\/slides\/slide(\d+)\.xml$/.exec(n)?.[1]) }))
    .filter((s) => Number.isSafeInteger(s.no))
    .sort((a, b) => a.no - b.no);
  const out: string[] = [];
  for (const [i, s] of slides.entries()) {
    const lines = paragraphs(await zip.file(s.n)!.async("string"));
    const notesPath = await notesPathOf(zip, s.no);
    const notesXml = notesPath ? await zip.file(notesPath)?.async("string") : undefined;
    // the slide-number placeholder of a notes page is digits only
    const notes = notesXml ? paragraphs(notesXml).filter((l) => !/^\d+$/.test(l)) : [];
    if (!lines.length && !notes.length) continue;
    const md = [`## 슬라이드 ${i + 1}`, ...lines, ...notes.map((l, k) => (k === 0 ? `> 노트: ${l}` : `> ${l}`))].join("\n");
    chars += [...md].length;
    if (chars > maxChars) throw tooLong();
    out.push(md);
  }
  return out.join("\n\n");
}

// A conversion can hold hundreds of MB while it runs (mammoth's DOM, inflated XML): parallel uploads queue instead of
// stacking their memory. The same pattern as the PDF export.
let queue: Promise<unknown> = Promise.resolve();

/**
 * Converts one uploaded material to markdown. Throws VALIDATION: unsupported extension 「마크다운·txt·docx·pptx만
 * 올릴 수 있어요」, an unreadable or oversized docx/pptx 「파일을 읽을 수 없어요」, more text than `maxChars` (or text XML over
 * 20 MB) 「자료 글자 수가 너무 많아요 (회의당 10만 자)」 — refused before the heavy parse where it can be —, no text
 * 「글이 없는 파일이에요」. Conversions run one at a time per process (see `queue`).
 */
export function convertMaterial(
  name: string,
  bytes: Uint8Array,
  maxChars = MATERIAL_MAX_TOTAL_CHARS,
): Promise<{ format: MaterialFormat; markdown: string }> {
  const run = queue.then(() => convertNow(name, bytes, maxChars));
  queue = run.catch(() => undefined);
  return run;
}

async function convertNow(name: string, bytes: Uint8Array, maxChars: number): Promise<{ format: MaterialFormat; markdown: string }> {
  const format = materialFormatOf(name);
  if (!format) throw new AppError("VALIDATION", UNSUPPORTED_MESSAGE);
  const markdown =
    format === "docx"
      ? await docxToMarkdown(bytes, maxChars)
      : format === "pptx"
        ? tidy(await pptxToMarkdown(bytes, maxChars))
        : tidy(decodeText(bytes));
  if (!markdown) throw new AppError("VALIDATION", EMPTY_MESSAGE);
  return { format, markdown };
}
