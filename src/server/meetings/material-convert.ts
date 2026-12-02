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
 * Inflated size allowed for everything in a docx/pptx that is not media (`word/media/`, `ppt/media/`, image, audio and
 * video files), `[Content_Types].xml` and every `.rels` included. This bounds all the XML mammoth (about 50 bytes of
 * memory per XML byte) and the slide reader can parse. Checked before anything is parsed.
 */
export const TEXT_PARTS_MAX_BYTES = 10_000_000;
/** Wall-clock budget of reading one pptx, checked between slides. */
export const PPTX_TIME_BUDGET_MS = 10_000;
/** Conversions allowed to wait behind the running one; more are refused with MATERIAL_BUSY_MESSAGE. */
export const CONVERT_MAX_WAITING = 2;
export const MATERIAL_BUSY_MESSAGE = "다른 자료를 변환하는 중이에요. 잠시 후 다시 올려 주세요";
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

/** UTF-16 by its BOM (Windows Notepad "Unicode"); else UTF-8 first (strict), then CP949 / EUC-KR. BOMs are dropped. */
function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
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

const MEDIA_EXT =
  /\.(png|jpe?g|jfif|gif|bmp|tiff?|emf|wmf|emz|wmz|ico|webp|heic|wdp|mp3|wav|m4a|aac|wma|ogg|oga|flac|mp4|m4v|mov|avi|wmv|mpe?g|webm|mkv|3gp)$/i;
/** Pictures, sound and video: never parsed, so outside the text-parts budget (SVG is XML and counts). */
const isMedia = (name: string) => /^(word|ppt)\/media\//.test(name) || MEDIA_EXT.test(name);

/** Files (not folders) that are not media: everything a parser might read. */
const textParts = (zip: JSZip) => Object.values(zip.files).filter((f) => !f.dir && !isMedia(f.name));

/** The non-media entries together stay within TEXT_PARTS_MAX_BYTES (declared sizes, held to by checkInflatedSizes). */
function checkTextParts(zip: JSZip): void {
  const total = textParts(zip).reduce((s, f) => s + (declaredSize(f) ?? Infinity), 0);
  if (total > TEXT_PARTS_MAX_BYTES) throw tooLong();
}

/** Characters inside `<w:t>` elements (any prefix, as mammoth reads by namespace), counted with the linear tokenizer. */
function wordTextLength(xml: string): number {
  let n = 0;
  let inText = false;
  for (const t of xmlTokens(xml)) {
    if ("text" in t) {
      if (inText) n += [...decodeEntities(t.text)].length;
    } else if (localName(t.tag) === "t") inText = !t.close && !t.self;
  }
  return n;
}

/**
 * A parser's DOM grows with the number of nodes, not bytes: 15 KB of deflated `<w:br/>` is 1.4 M elements and
 * gigabytes in mammoth. Every part that is parsed is held to XML_MAX_ELEMENTS together, counted before parsing. The
 * count is a superset of what any XML parser builds: every `<` that does not start a closing tag (elements under any
 * name, comments, processing instructions, and stray `<`), in one linear pass.
 */
export const XML_MAX_ELEMENTS = 300_000;

function elementBudget() {
  let used = 0;
  return (xml: string) => {
    for (let i = xml.indexOf("<"); i >= 0; i = xml.indexOf("<", i + 1)) {
      if (xml.charCodeAt(i + 1) !== 47 /* "/" */ && ++used > XML_MAX_ELEMENTS) throw tooLong();
    }
    return xml;
  };
}

const localName = (tag: string) => tag.slice(tag.lastIndexOf(":") + 1);

/** Every value of the attribute in one tag, either quote, entities decoded (a superset of what xmldom reads). */
function attrValues(tag: string, name: string): string[] {
  return [...tag.matchAll(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "g"))].map((m) => decodeEntities(m[1] ?? m[2]));
}

/** Targets of the relationships whose Type ends with `/<type>`, with any element prefix (a superset of mammoth's). */
function relTargets(rels: string, type: string): string[] {
  const out: string[] = [];
  for (const t of xmlTokens(rels)) {
    if ("text" in t || t.close || localName(t.tag) !== "Relationship") continue;
    if (attrValues(t.raw, "Type").some((ty) => ty.endsWith(`/${type}`))) out.push(...attrValues(t.raw, "Target"));
  }
  return out;
}

/** mammoth's `zipfile.joinPath` and `stripPrefix(…, "/")`: no `..` handling, an absolute part restarts the path. */
function mammothPath(...parts: string[]): string {
  let kept: string[] = [];
  for (const p of parts.filter(Boolean)) kept = p.startsWith("/") ? [p] : [...kept, p];
  const path = kept.join("/");
  return path.startsWith("/") ? path.slice(1) : path;
}

const readEntry = (zip: JSZip, path: string) => zip.file(path)?.async("string");

/**
 * The parts mammoth may parse, resolved the way it does (`docx-reader.js` `findPartPaths`), but taking every
 * candidate target instead of the first that exists. A docx whose parts resolve to a media entry (outside the
 * text-parts budget) is refused before mammoth sees it.
 */
async function checkDocxParts(zip: JSZip): Promise<void> {
  const exists = (p: string) => !!zip.file(p);
  const pick = (rels: string, type: string, base: string, fallback: string) => {
    const found = relTargets(rels, type).map((t) => mammothPath(base, t)).filter(exists);
    return found.length ? found : [fallback];
  };
  const refuseMedia = (p: string) => {
    if (exists(p) && isMedia(p)) throw unreadable();
  };
  const mains = pick((await readEntry(zip, "_rels/.rels")) ?? "", "officeDocument", "", "word/document.xml");
  for (const main of mains) {
    refuseMedia(main);
    const slash = main.lastIndexOf("/");
    const dir = slash < 0 ? "" : main.slice(0, slash);
    const relsPath = mammothPath(dir, "_rels", `${main.slice(slash + 1)}.rels`);
    refuseMedia(relsPath);
    const rels = (await readEntry(zip, relsPath)) ?? "";
    for (const name of ["comments", "endnotes", "footnotes", "numbering", "styles"]) {
      pick(rels, name, dir, `word/${name}.xml`).forEach(refuseMedia);
    }
  }
}

// Only body text is kept. mammoth repeats a footnote/endnote under every reference to it, so a short file can make it
// emit gigabytes: the note parts (and their rels) are left out of what mammoth reads, and every reference element is
// removed from what it does read, so a rels Target pointing a note relationship at some other part cannot bring it
// back. Anything still looking like a reference after that is refused rather than trusted.
const NOTE_PARTS = /(^|\/)(_rels\/)?(footnotes|endnotes|comments)[^/]*\.xml(\.rels)?$/i;
const NOTE_REF_NAME = String.raw`(?:[A-Za-z_][\w.-]*:)?(?:footnote|endnote|comment)Reference`;
const NOTE_REF_TAG = new RegExp(
  String.raw`<${NOTE_REF_NAME}(?:\s+[^\s=<>/]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*/?>|</${NOTE_REF_NAME}\s*>`,
  "g",
);
const NOTE_REF_LEFT = new RegExp(String.raw`<\s*/?\s*${NOTE_REF_NAME}(?![\w.-])`);
/** mammoth's html is refused above this (a full 100k-char material with dense tables stays well under it) */
export const HTML_MAX_CHARS = 10 * MATERIAL_MAX_TOTAL_CHARS;

function withoutNoteReferences(xml: string): string {
  const out = xml.replace(NOTE_REF_TAG, "");
  if (NOTE_REF_LEFT.test(out)) throw unreadable();
  return out;
}

async function docxToMarkdown(bytes: Uint8Array, maxChars: number): Promise<string> {
  const zip = await loadZip(bytes);
  // mammoth builds a DOM of what it parses (gigabytes for tens of MB of XML). The safety boundary: mammoth only ever
  // sees a rebuilt zip of the non-media entries, which are held to 10 MB together, however the rels are written. Too
  // much text is refused before it runs (counted over every non-media part). checkDocxParts is an extra early refusal
  // of parts named as media, not the boundary (its tag scan is not a full XML parser).
  checkTextParts(zip);
  await checkDocxParts(zip);
  const textOnly = new JSZip();
  const counted = elementBudget();
  let chars = 0;
  for (const f of textParts(zip)) {
    const xml = new TextDecoder().decode(await f.async("uint8array"));
    chars += wordTextLength(xml);
    if (chars > maxChars) throw tooLong();
    if (NOTE_PARTS.test(f.name)) continue;
    // every part mammoth may read is counted (it is handed the whole rebuilt zip)
    textOnly.file(f.name, counted(withoutNoteReferences(xml)), { createFolders: false });
  }
  const buffer = await textOnly.generateAsync({ type: "nodebuffer", compression: "STORE" });
  const { default: mammoth } = await import("mammoth");
  let html: string;
  try {
    const r = await mammoth.convertToHtml(
      { buffer },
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
  if (html.length > HTML_MAX_CHARS) throw tooLong();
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

const NOTES_PATH = /^ppt\/notesSlides\/notesSlide\d+\.xml$/;

/** The notes slide a slide links to (its .rels): only a `ppt/notesSlides/notesSlideN.xml` that exists. */
async function notesPathOf(zip: JSZip, slideNo: number, counted: (xml: string) => string): Promise<string | null> {
  const rels = await readEntry(zip, `ppt/slides/_rels/slide${slideNo}.xml.rels`);
  if (!rels) return null;
  for (const target of relTargets(counted(rels), "notesSlide")) {
    const parts = target.startsWith("/") ? [] : ["ppt", "slides"];
    for (const seg of target.split("/")) {
      if (seg === "..") parts.pop();
      else if (seg && seg !== ".") parts.push(seg);
    }
    const path = parts.join("/");
    if (NOTES_PATH.test(path) && zip.file(path)) return path;
  }
  return null;
}

async function pptxToMarkdown(bytes: Uint8Array, maxChars: number, budgetMs: number): Promise<string> {
  const zip = await loadZip(bytes);
  checkTextParts(zip);
  const started = Date.now();
  let chars = 0;
  const slides = Object.keys(zip.files)
    .map((n) => ({ n, no: Number(/^ppt\/slides\/slide(\d+)\.xml$/.exec(n)?.[1]) }))
    .filter((s) => Number.isSafeInteger(s.no))
    .sort((a, b) => a.no - b.no);
  // each notes file is read and parsed once, however many slides name it
  const notesOf = new Map<string, string[]>();
  const counted = elementBudget();
  const out: string[] = [];
  for (const [i, s] of slides.entries()) {
    if (Date.now() - started > budgetMs) throw unreadable();
    const lines = paragraphs(counted(await zip.file(s.n)!.async("string")));
    const notesPath = await notesPathOf(zip, s.no, counted);
    let notes: string[] = [];
    if (notesPath) {
      if (!notesOf.has(notesPath)) {
        // the slide-number placeholder of a notes page is digits only
        notesOf.set(notesPath, paragraphs(counted((await readEntry(zip, notesPath)) ?? "")).filter((l) => !/^\d+$/.test(l)));
      }
      notes = notesOf.get(notesPath)!;
    }
    if (!lines.length && !notes.length) continue;
    const md = [`## 슬라이드 ${i + 1}`, ...lines, ...notes.map((l, k) => (k === 0 ? `> 노트: ${l}` : `> ${l}`))].join("\n");
    chars += [...md].length;
    if (chars > maxChars) throw tooLong();
    out.push(md);
  }
  return out.join("\n\n");
}

// A conversion can hold hundreds of MB while it runs (mammoth's DOM, inflated XML): parallel uploads queue instead of
// stacking their memory (the same pattern as the PDF export), and at most CONVERT_MAX_WAITING wait.
let queue: Promise<unknown> = Promise.resolve();
let pending = 0;

/** True while no further conversion would be accepted (the upload route asks before reading the body). */
export const materialConversionBusy = () => pending > CONVERT_MAX_WAITING;

/**
 * Converts one uploaded material to markdown. Throws VALIDATION: unsupported extension 「마크다운·txt·docx·pptx만
 * 올릴 수 있어요」, an unreadable docx/pptx (or one over the zip limits, or a pptx over its time budget) 「파일을 읽을 수
 * 없어요」, more text than `maxChars` or text parts over 10 MB 「자료 글자 수가 너무 많아요 (회의당 10만 자)」 — refused
 * before the heavy parse —, no text 「글이 없는 파일이에요」. Conversions run one at a time per process; with
 * CONVERT_MAX_WAITING already waiting it throws RATE_LIMITED 「다른 자료를 변환하는 중이에요. 잠시 후 다시 올려 주세요」.
 * `pptxBudgetMs` exists for tests.
 */
export function convertMaterial(
  name: string,
  bytes: Uint8Array,
  maxChars = MATERIAL_MAX_TOTAL_CHARS,
  o: { pptxBudgetMs?: number } = {},
): Promise<{ format: MaterialFormat; markdown: string }> {
  if (materialConversionBusy()) return Promise.reject(new AppError("RATE_LIMITED", MATERIAL_BUSY_MESSAGE));
  pending++;
  const run = queue.then(() => convertNow(name, bytes, maxChars, o.pptxBudgetMs ?? PPTX_TIME_BUDGET_MS));
  queue = run.catch(() => undefined);
  return run.finally(() => {
    pending--;
  });
}

async function convertNow(
  name: string,
  bytes: Uint8Array,
  maxChars: number,
  pptxBudgetMs: number,
): Promise<{ format: MaterialFormat; markdown: string }> {
  const format = materialFormatOf(name);
  if (!format) throw new AppError("VALIDATION", UNSUPPORTED_MESSAGE);
  const markdown =
    format === "docx"
      ? await docxToMarkdown(bytes, maxChars)
      : format === "pptx"
        ? tidy(await pptxToMarkdown(bytes, maxChars, pptxBudgetMs))
        : tidy(decodeText(bytes));
  if (!markdown) throw new AppError("VALIDATION", EMPTY_MESSAGE);
  return { format, markdown };
}
