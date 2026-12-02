import { beforeEach, describe, expect, it } from "vitest";
import { XMLValidator } from "fast-xml-parser";
import JSZip from "jszip";
import * as Y from "yjs";
import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { map, projectMember } from "@/server/db/schema";
import { createMap } from "@/server/services/maps";
import { addChild, getTree, updateNode, type TreeNode } from "@/lib/mindmap/doc";
import { fromOutline } from "@/lib/mindmap/outline";
import { mapToMarkdown } from "@/server/export/markdown";
import { mapToDocx } from "@/server/export/docx";
import { mapToPptx } from "@/server/export/pptx";
import { mapToHwpx } from "@/server/export/hwpx";
import { contentDisposition } from "@/server/export/filename";
import { exportMap, MAX_EXPORT_CHARS, MAX_EXPORT_NODES } from "@/server/export";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser } from "../helpers/fixtures";

const TITLE = "한글 제목 <&> \"큰\" '작은'";
const NASTY = ["a<b>&c", "따옴표 \"x\" 'y'", "줄\n바꿈", "이모지 🚀 ok", "]]> <![CDATA[ <script>alert(1)</script>"];

function sampleTree(): TreeNode {
  const doc = new Y.Doc();
  fromOutline(
    doc,
    [
      "- 브레인스토밍 주제",
      "  - 가지 하나",
      "    - 손자 A",
      "      - 증손 A1",
      "        - 현손 A1x",
      "  - 가지 둘",
      "    - 손자 B",
    ].join("\n"),
  );
  const t = getTree(doc);
  const b1 = t.children[0];
  const b2 = t.children[1];
  for (const text of NASTY) addChild(doc, b2.id, text);
  updateNode(doc, b1.id, { note: "메모 첫줄\n메모 <둘째>줄 & 끝", checked: true, emoji: "⭐" });
  updateNode(doc, b2.id, { checked: false });
  return getTree(doc);
}

const flat = (t: TreeNode): TreeNode[] => [t, ...t.children.flatMap(flat)];
const decode = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&amp;/g, "&");
/** Visible text of an OOXML/OWPML part, paragraphs and breaks as newlines. */
function visible(xml: string): string {
  return decode(xml.replace(/<\/(w:p|a:p|hp:p)>|<w:br\/>|<a:br\/>|<hp:lineBreak\/>/g, "\n").replace(/<[^>]+>/g, ""));
}
function expectAllTexts(text: string, tree: TreeNode, withNotes = true) {
  const normalized = text.replace(/\s+/g, " ");
  for (const n of flat(tree)) {
    for (const line of n.text.split("\n")) expect(normalized, `missing: ${line}`).toContain(line.trim());
    if (withNotes && n.note) for (const line of n.note.split("\n")) expect(normalized, `missing note: ${line}`).toContain(line.trim());
  }
}

describe("markdown", () => {
  it("starts with # title and contains every node text", () => {
    const tree = sampleTree();
    const md = mapToMarkdown(TITLE, tree);
    expect(md.startsWith(`# ${TITLE}\n\n- `)).toBe(true);
    expectAllTexts(md, tree, false); // the Markdown outline carries node texts only (re-importable)
  });
});

describe("contentDisposition", () => {
  it("uses RFC 5987 filename* with an ASCII fallback and strips path/control chars", () => {
    const h = contentDisposition('한글/제목:?"\n.md');
    expect(h).toMatch(/^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''[A-Za-z0-9%._~-]+$/);
    expect(h).toContain(encodeURIComponent("한글_제목____.md"));
    expect(h).not.toMatch(/[\r\n]/);
  });
});

describe("docx", () => {
  it("is a valid zip whose document.xml has every node text, escaped", async () => {
    const tree = sampleTree();
    const buf = await mapToDocx(TITLE, tree);
    const zip = await JSZip.loadAsync(buf);
    expect(Object.keys(zip.files)).toContain("word/document.xml");
    const xml = await zip.file("word/document.xml")!.async("string");
    expect(xml).not.toContain("<script>");
    expect(xml).toContain("&lt;script&gt;");
    const text = visible(xml);
    expect(text).toContain(TITLE);
    expectAllTexts(text, tree);
    expect(text).toContain("☑");
    expect(text).toContain("☐");
  });
});

describe("pptx", () => {
  it("has a cover plus one slide per first-level branch, with every node text", async () => {
    const tree = sampleTree();
    const zip = await JSZip.loadAsync(await mapToPptx(TITLE, tree));
    const slides = Object.keys(zip.files).filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f));
    expect(slides.length).toBe(1 + tree.children.length);
    let all = "";
    for (const f of slides) {
      const xml = await zip.file(f)!.async("string");
      expect(xml).not.toContain("<script>");
      all += visible(xml) + "\n";
    }
    expect(all).toContain(TITLE);
    expectAllTexts(all, tree);
  });
});

describe("hwpx", () => {
  it("has the OWPML package structure and every node text", async () => {
    const tree = sampleTree();
    const buf = await mapToHwpx(TITLE, tree);
    const zip = await JSZip.loadAsync(buf);
    const names = Object.keys(zip.files);
    expect(names[0]).toBe("mimetype");
    expect(await zip.file("mimetype")!.async("string")).toBe("application/hwp+zip");
    // mimetype is the first local entry and stored uncompressed
    expect(buf.readUInt16LE(8)).toBe(0);
    expect(buf.subarray(30, 38).toString()).toBe("mimetype");
    for (const p of ["META-INF/container.xml", "Contents/content.hpf", "Contents/header.xml", "Contents/section0.xml", "version.xml"]) {
      expect(names, p).toContain(p);
    }
    const section = await zip.file("Contents/section0.xml")!.async("string");
    expect(section).not.toContain("<script>");
    const text = visible(section);
    expect(text).toContain(TITLE);
    expectAllTexts(text, tree);
    // control characters never reach the XML
    expect(section).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/);
  });
});

describe("exportMap service", () => {
  let db: DB;
  let owner: { id: string };
  let viewer: { id: string };
  let outsider: { id: string };
  let mapId: string;

  beforeEach(async () => {
    db = await createTestDb();
    owner = await createUser(db, { username: "exp_owner" });
    viewer = await createUser(db, { username: "exp_viewer" });
    outsider = await createUser(db, { username: "exp_out" });
    const p = await createProjectFor(db, owner.id, "P");
    await db.insert(projectMember).values({ projectId: p.id, userId: viewer.id, role: "viewer" });
    mapId = (await createMap(db, owner.id, { projectId: p.id, title: "내 맵", templateKey: "brainstorm" })).id;
  });

  it("lets a viewer export all formats with correct types and names", async () => {
    const want = {
      md: ["text/markdown; charset=utf-8", "내 맵.md"],
      docx: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "내 맵.docx"],
      pptx: ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "내 맵.pptx"],
      hwpx: ["application/hwp+zip", "내 맵.hwpx"],
      pdf: ["application/pdf", "내 맵.pdf"],
    } as const;
    for (const f of ["md", "docx", "pptx", "hwpx", "pdf"] as const) {
      const r = await exportMap(db, null, viewer.id, mapId, f);
      expect(r.contentType).toBe(want[f][0]);
      expect(r.filename).toBe(want[f][1]);
      expect(r.body.length).toBeGreaterThan(100);
      if (f === "pdf") expect(r.body.subarray(0, 5).toString()).toBe("%PDF-");
      else if (f !== "md") expect((await JSZip.loadAsync(r.body)).files).toBeTruthy();
    }
  });

  it("hides the map from outsiders and rejects unknown formats", async () => {
    await expect(exportMap(db, null, outsider.id, mapId, "md")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(exportMap(db, null, outsider.id, mapId, "pdf")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(exportMap(db, null, owner.id, mapId, "exe" as never)).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("prefers the live state and caps the node count", async () => {
    const d = new Y.Doc();
    const [row] = await db.select({ ydoc: map.ydoc }).from(map).where(eq(map.id, mapId));
    Y.applyUpdate(d, row.ydoc!);
    const root = getTree(d).id;
    addChild(d, root, "라이브 전용");
    const live = { getLiveState: () => Y.encodeStateAsUpdate(d) } as never;
    const r = await exportMap(db, live, owner.id, mapId, "md");
    expect(r.body.toString()).toContain("라이브 전용");

    for (let i = 0; i < MAX_EXPORT_NODES; i++) addChild(d, root, `n${i}`);
    await db.update(map).set({ ydoc: Buffer.from(Y.encodeStateAsUpdate(d)) }).where(eq(map.id, mapId));
    await expect(exportMap(db, null, owner.id, mapId, "md")).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("caps the total text length without truncating", async () => {
    const d = new Y.Doc();
    const [row] = await db.select({ ydoc: map.ydoc }).from(map).where(eq(map.id, mapId));
    Y.applyUpdate(d, row.ydoc!);
    const root = getTree(d).id;
    const used = () => flat(getTree(d)).reduce((s, n) => s + n.text.length + n.note.length, 0);
    // just under the cap: still exported in full
    const chunk = "가".repeat(9_000);
    while (used() + chunk.length <= MAX_EXPORT_CHARS) addChild(d, root, chunk);
    const live = { getLiveState: () => Y.encodeStateAsUpdate(d) } as never;
    const ok = await exportMap(db, live, viewer.id, mapId, "md");
    expect(ok.body.toString().split(chunk).length - 1).toBe(flat(getTree(d)).filter((n) => n.text === chunk).length);
    // over the cap (via a note): rejected for every format
    updateNode(d, root, { note: "메".repeat(MAX_EXPORT_CHARS - used() + 1) });
    for (const f of ["md", "pdf"] as const) {
      await expect(exportMap(db, live, viewer.id, mapId, f)).rejects.toMatchObject({ code: "VALIDATION", message: "맵 글이 너무 많아 내보낼 수 없어요" });
    }
  });
});

describe("invalid XML characters", () => {
  // built from code points so the source holds no invisible characters
  const BAD = String.fromCharCode(0x00, 0x08, 0x0b, 0x1f, 0xfffe, 0xffff, 0xd800);
  const bad = (s: string) => `${s.slice(0, 1)}${BAD}${s.slice(1)}`;
  const INVALID = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(0x0b, 0x0c)}${String.fromCharCode(0x0e)}-${String.fromCharCode(0x1f, 0xfffe, 0xffff)}]`);

  function hostileTree(): TreeNode {
    const doc = new Y.Doc();
    fromOutline(doc, "- 루트\n  - 가지");
    const t = getTree(doc);
    addChild(doc, t.children[0].id, bad("자식텍스트"));
    updateNode(doc, t.children[0].id, { text: bad("가지텍스트"), note: bad("메모텍스트"), emoji: bad("⭐") });
    updateNode(doc, t.id, { text: bad("루트텍스트") });
    return getTree(doc);
  }
  const wellFormed = (xml: string, name: string) => {
    const r = XMLValidator.validate(xml);
    expect(r === true ? true : JSON.stringify(r), `${name} is well-formed XML`).toBe(true);
    expect(INVALID.test(xml), `${name} has no invalid XML chars`).toBe(false);
    expect(xml.includes(String.fromCharCode(0xd800)), `${name} has no lone surrogate`).toBe(false);
  };

  it("strips them in docx, pptx and hwpx and keeps every part well-formed", async () => {
    const tree = hostileTree();
    const title = bad("제목");
    const clean = (s: string) => s.replace(INVALID, "").replace(String.fromCharCode(0xd800), "");
    const want = ["제목", "루트텍스트", "가지텍스트", "메모텍스트", "자식텍스트"];

    const docx = await JSZip.loadAsync(await mapToDocx(title, tree));
    const pptx = await JSZip.loadAsync(await mapToPptx(title, tree));
    const hwpx = await JSZip.loadAsync(await mapToHwpx(title, tree));
    const parts: [JSZip, string][] = [
      [docx, "word/document.xml"],
      ...Object.keys(pptx.files).filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f)).map((f): [JSZip, string] => [pptx, f]),
      [hwpx, "Contents/section0.xml"],
      [hwpx, "Contents/header.xml"],
      [hwpx, "Contents/content.hpf"],
      [hwpx, "META-INF/container.xml"],
      [hwpx, "version.xml"],
    ];
    let all = "";
    for (const [z, name] of parts) {
      const xml = await z.file(name)!.async("string");
      wellFormed(xml, name);
      all += visible(xml);
    }
    // a lone surrogate becomes U+FFFD (toWellFormed); drop it to compare the surrounding text
    const text = all.split(String.fromCharCode(0xfffd)).join("");
    for (const w of want) expect(text, w).toContain(w);
    expect(clean(all)).toBe(all);
    expect(mapToMarkdown(title, tree)).not.toMatch(INVALID);
  });
});
