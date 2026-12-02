import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { Document, HeadingLevel, Packer, Paragraph } from "docx";
import PptxGenJS from "pptxgenjs";
import {
  checkInflatedSizes, checkZipLimits, convertMaterial, htmlToMarkdown, MATERIAL_TOO_LONG_MESSAGE as TOO_LONG, TEXT_XML_MAX_BYTES, ZIP_MAX_ENTRIES,
} from "@/server/meetings/material-convert";

const UNSUPPORTED = "마크다운·txt·docx·pptx만 올릴 수 있어요";
const UNREADABLE = "파일을 읽을 수 없어요";
const EMPTY = "글이 없는 파일이에요";

const utf8 = (s: string) => new TextEncoder().encode(s);

async function docxOf(children: Paragraph[]): Promise<Uint8Array> {
  return new Uint8Array(await Packer.toBuffer(new Document({ sections: [{ children }] })));
}

async function agendaDocx(): Promise<Uint8Array> {
  return docxOf([
    new Paragraph({ text: "안건", heading: HeadingLevel.HEADING_1 }),
    new Paragraph({ text: "예산", bullet: { level: 0 } }),
    new Paragraph({ text: "일정", bullet: { level: 0 } }),
  ]);
}

async function twoSlides(): Promise<Uint8Array> {
  const p = new PptxGenJS();
  p.addSlide().addText("첫 장", { x: 1, y: 1, w: 5, h: 1 });
  const s2 = p.addSlide();
  s2.addText("둘째 장", { x: 1, y: 1, w: 5, h: 1 });
  s2.addNotes("발표 메모");
  return new Uint8Array((await p.write({ outputType: "nodebuffer" })) as Buffer);
}

/** Rewrites one entry's declared uncompressed size in both the local header and the central directory. */
function patchDeclaredSize(zipBytes: Uint8Array, entry: string, size: number): Uint8Array {
  const b = Buffer.from(zipBytes);
  const name = Buffer.from(entry);
  let patched = 0;
  for (let i = 0; i < b.length - 4; i++) {
    const sig = b.readUInt32LE(i);
    if (sig === 0x04034b50 && b.subarray(i + 30, i + 30 + name.length).equals(name) && b.readUInt16LE(i + 26) === name.length) {
      b.writeUInt32LE(size, i + 22);
      patched++;
    } else if (sig === 0x02014b50 && b.subarray(i + 46, i + 46 + name.length).equals(name) && b.readUInt16LE(i + 28) === name.length) {
      b.writeUInt32LE(size, i + 24);
      patched++;
    }
  }
  if (patched < 2) throw new Error(`entry ${entry} not found`);
  return new Uint8Array(b);
}

describe("convertMaterial", () => {
  it("md and txt pass through; CP949 txt decodes", async () => {
    expect(await convertMaterial("안건.md", utf8("# 안건\n\n- 예산\n"))).toEqual({ format: "md", markdown: "# 안건\n\n- 예산" });
    expect(await convertMaterial("메모.TXT", utf8("회의 메모"))).toEqual({ format: "txt", markdown: "회의 메모" });
    const euckr = Buffer.from([0xc8, 0xb8, 0xc0, 0xc7, 0x20, 0xbe, 0xc8, 0xb0, 0xc7]);
    expect(await convertMaterial("old.txt", new Uint8Array(euckr))).toEqual({ format: "txt", markdown: "회의 안건" });
  });

  it("strips NUL characters and a UTF-8 BOM", async () => {
    const r = await convertMaterial("a.txt", new Uint8Array([0xef, 0xbb, 0xbf, ...utf8("가\u0000나")]));
    expect(r.markdown).toBe("가나");
  });

  it("docx keeps heading and list order", async () => {
    const r = await convertMaterial("안건.docx", await agendaDocx());
    expect(r.format).toBe("docx");
    const h = r.markdown.indexOf("# 안건");
    const a = r.markdown.indexOf("- 예산");
    const b = r.markdown.indexOf("- 일정");
    expect(h).toBeGreaterThanOrEqual(0);
    expect(a).toBeGreaterThan(h);
    expect(b).toBeGreaterThan(a);
  });

  it("pptx gives slides in order with notes", async () => {
    const r = await convertMaterial("발표.pptx", await twoSlides());
    expect(r).toEqual({ format: "pptx", markdown: "## 슬라이드 1\n첫 장\n\n## 슬라이드 2\n둘째 장\n> 노트: 발표 메모" });
  });

  it("pptx slides are ordered by their number, not by zip order", async () => {
    const zip = new JSZip();
    const slide = (t: string) => `<p:sld xmlns:a="a" xmlns:p="p"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
    zip.file("ppt/slides/slide10.xml", slide("열째"));
    zip.file("ppt/slides/slide2.xml", slide("둘째"));
    zip.file("ppt/slides/slide1.xml", slide("첫째 &amp; &lt;b&gt;"));
    const bytes = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    expect((await convertMaterial("x.pptx", bytes)).markdown).toBe(
      "## 슬라이드 1\n첫째 & <b>\n\n## 슬라이드 2\n둘째\n\n## 슬라이드 3\n열째",
    );
  });

  it("pptx: self-closing tags and hostile XML are read in one linear pass", async () => {
    const zip = new JSZip();
    zip.file("ppt/slides/slide1.xml", '<a:p/><a:p><a:t/><a:r><a:t xml:space="preserve">하나 </a:t></a:r><a:r><a:t>둘</a:t></a:r></a:p>');
    // no closing tags and an endless tag name: a backtracking pattern would take minutes here
    zip.file("ppt/slides/slide2.xml", `${"<a:p><a:t>".repeat(100_000)}<${"a".repeat(500_000)} ${"b ".repeat(200_000)}<a:p><a:t>끝</a:t></a:p>`);
    const bytes = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    const t0 = Date.now();
    const r = await convertMaterial("x.pptx", bytes);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(r.markdown.startsWith("## 슬라이드 1\n하나 둘\n\n## 슬라이드 2\n")).toBe(true);
    expect(r.markdown.endsWith("끝")).toBe(true);
  });

  it("unsupported extensions are rejected", async () => {
    for (const name of ["a.ppt", "a.doc", "a.pdf", "noext", "docx", ".md.exe"]) {
      await expect(convertMaterial(name, utf8("hello"))).rejects.toMatchObject({ code: "VALIDATION", message: UNSUPPORTED });
    }
  });

  it("a renamed non-zip .docx is 파일을 읽을 수 없어요", async () => {
    await expect(convertMaterial("가짜.docx", utf8("this is not a zip"))).rejects.toMatchObject({ code: "VALIDATION", message: UNREADABLE });
    await expect(convertMaterial("가짜.pptx", utf8("this is not a zip"))).rejects.toMatchObject({ code: "VALIDATION", message: UNREADABLE });
  });

  it("zip over the entry limit is rejected before inflating", async () => {
    const zip = new JSZip();
    for (let i = 0; i <= ZIP_MAX_ENTRIES; i++) zip.file(`e${i}.txt`, "");
    const bytes = await zip.generateAsync({ type: "uint8array" });
    await expect(convertMaterial("many.pptx", bytes)).rejects.toMatchObject({ code: "VALIDATION", message: UNREADABLE });
  });

  it("zip over the unzipped-bytes limit is rejected", async () => {
    const zip = await JSZip.loadAsync(await agendaDocx());
    expect(() => checkZipLimits(zip)).not.toThrow();
    expect(() => checkZipLimits(zip, { entries: 2_000, bytes: 1_000 })).toThrow(UNREADABLE);
    expect(() => checkZipLimits(zip, { entries: 3, bytes: 60_000_000 })).toThrow(UNREADABLE);
  });

  it("an entry that inflates past its declared size is rejected (lying zip)", async () => {
    const zip = new JSZip();
    zip.file("[Content_Types].xml", "<x/>");
    zip.file("ppt/slides/slide1.xml", `<a:t>${"가".repeat(200_000)}</a:t>`);
    const honest = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    const lying = patchDeclaredSize(honest, "ppt/slides/slide1.xml", 10);
    await expect(convertMaterial("bomb.pptx", lying)).rejects.toMatchObject({ code: "VALIDATION", message: UNREADABLE });
    const docLying = patchDeclaredSize(await agendaDocx(), "word/document.xml", 10);
    await expect(convertMaterial("bomb.docx", docLying)).rejects.toMatchObject({ code: "VALIDATION", message: UNREADABLE });
  });

  it("inflating stops at the running byte cap", async () => {
    const zip = await JSZip.loadAsync(await agendaDocx());
    await expect(checkInflatedSizes(zip)).resolves.toBeUndefined();
    await expect(checkInflatedSizes(zip, 1_000)).rejects.toMatchObject({ code: "VALIDATION", message: UNREADABLE });
    // a lying entry stops once it outgrows its declared size, long before JSZip's own end-of-entry check
    const big = new JSZip();
    big.file("a.xml", "a".repeat(40_000_000));
    const lying = await JSZip.loadAsync(patchDeclaredSize(await big.generateAsync({ type: "uint8array", compression: "DEFLATE" }), "a.xml", 100));
    let seen = 0;
    type Stream = { on(e: "data", f: (c: Uint8Array) => void): unknown };
    const f = lying.files["a.xml"] as unknown as { internalStream(t: "uint8array"): Stream };
    const orig = f.internalStream.bind(f);
    f.internalStream = (t) => {
      const s = orig(t);
      s.on("data", (c) => (seen += c.length));
      return s;
    };
    await expect(checkInflatedSizes(lying)).rejects.toMatchObject({ message: UNREADABLE });
    // granularity: one 16 KB compressed chunk (~16 MB of "a"), not the whole 40 MB
    expect(seen).toBeLessThan(20_000_000);
  });

  it("docx over the text limit is refused before mammoth parses it", async () => {
    // not a document mammoth could read (it would say 파일을 읽을 수 없어요): the text count answers first
    const zip = new JSZip();
    zip.file("word/document.xml", `<w:document><w:t>${"가".repeat(60_000)}</w:t><w:t xml:space="preserve">${"나".repeat(40_001)}</w:t></w:document>`);
    const bytes = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    await expect(convertMaterial("long.docx", bytes)).rejects.toMatchObject({ code: "VALIDATION", message: TOO_LONG });
    // exactly at the limit the count passes (and mammoth then refuses this non-document)
    const ok = new JSZip();
    ok.file("word/document.xml", `<w:document><w:t>${"가".repeat(100_000)}</w:t></w:document>`);
    await expect(convertMaterial("fit.docx", await ok.generateAsync({ type: "uint8array", compression: "DEFLATE" }))).rejects.toMatchObject({ message: UNREADABLE });
    // a lower limit applies too
    await expect(convertMaterial("agenda.docx", await agendaDocx(), 3)).rejects.toMatchObject({ message: TOO_LONG });
    expect((await convertMaterial("agenda.docx", await agendaDocx(), 6)).markdown).toContain("# 안건");
  });

  it("text XML over 20 MB is refused (docx word/*.xml, pptx slides and notes)", async () => {
    const docx = new JSZip();
    docx.file("word/document.xml", `<w:document>${"<w:p/>".repeat(Math.ceil(TEXT_XML_MAX_BYTES / 6) + 1)}</w:document>`);
    await expect(convertMaterial("big.docx", await docx.generateAsync({ type: "uint8array", compression: "DEFLATE" }))).rejects.toMatchObject({ message: TOO_LONG });
    const pptx = new JSZip();
    const half = `<p:sld>${"<a:p/>".repeat(Math.ceil(TEXT_XML_MAX_BYTES / 12))}</p:sld>`;
    pptx.file("ppt/slides/slide1.xml", half);
    pptx.file("ppt/notesSlides/notesSlide1.xml", `${half}<a:p/>`);
    await expect(convertMaterial("big.pptx", await pptx.generateAsync({ type: "uint8array", compression: "DEFLATE" }))).rejects.toMatchObject({ message: TOO_LONG });
  });

  it("pptx over the text limit is refused while reading", async () => {
    const zip = new JSZip();
    const slide = (t: string) => `<p:sld><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:sld>`;
    zip.file("ppt/slides/slide1.xml", slide("가".repeat(60_000)));
    zip.file("ppt/slides/slide2.xml", slide("나".repeat(60_000)));
    await expect(convertMaterial("long.pptx", await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }))).rejects.toMatchObject({ message: TOO_LONG });
  });

  it("conversions run one at a time, in the order they came", async () => {
    const slow = await twoSlides();
    const done: string[] = [];
    await Promise.all([
      convertMaterial("a.pptx", slow).then(() => done.push("pptx")),
      convertMaterial("b.md", utf8("바로 끝나는 글")).then(() => done.push("md")),
      convertMaterial("c.pdf", utf8("x")).catch(() => done.push("rejected")),
      convertMaterial("d.txt", utf8("뒤의 글")).then(() => done.push("txt")),
    ]);
    // without the queue the .md (no zip, no await) would finish before the .pptx; a rejection does not stop the queue
    expect(done).toEqual(["pptx", "md", "rejected", "txt"]);
  });

  it("empty text is rejected", async () => {
    await expect(convertMaterial("a.md", utf8("  \n\n "))).rejects.toMatchObject({ code: "VALIDATION", message: EMPTY });
    await expect(convertMaterial("a.docx", await docxOf([new Paragraph({ text: "" })]))).rejects.toMatchObject({ message: EMPTY });
    const p = new PptxGenJS();
    p.addSlide();
    const empty = new Uint8Array((await p.write({ outputType: "nodebuffer" })) as Buffer);
    await expect(convertMaterial("a.pptx", empty)).rejects.toMatchObject({ message: EMPTY });
  });
});

describe("htmlToMarkdown", () => {
  it("keeps headings, lists and line breaks; strips other tags; decodes entities", () => {
    expect(
      htmlToMarkdown('<h2>제목</h2><p>첫 줄<br />둘째 &amp;lt; &#xAC00;&#44032; &quot;q&quot; &#39;s&#39;</p><ul><li>하나</li><li><a href="x">둘</a></li></ul><p></p><p></p><p></p><p>끝 <script>x</script></p>'),
    ).toBe('## 제목\n\n첫 줄\n둘째 &lt; 가가 "q" \'s\'\n\n- 하나\n- 둘\n\n끝 x');
  });

  it("drops out-of-range numeric entities instead of throwing", () => {
    expect(htmlToMarkdown("<p>a&#0;b&#x110000;c&#99999999999;d</p>")).toBe("abcd");
  });
});
