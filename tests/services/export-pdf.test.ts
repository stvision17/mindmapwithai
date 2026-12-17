import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { LAYOUT_KINDS, addChild, getTree, updateNode, type LayoutKind, type TreeNode } from "@/lib/mindmap/doc";
import { fromOutline } from "@/lib/mindmap/outline";
import { BASE, nodeTypography } from "@/lib/mindmap/nodeMetrics";
import { MAX_PAGE_SIDE, mapToPdf, pdfLayout, textRuns } from "@/server/export/pdf";
import { brand } from "@/brand";

const HAS_MALGUN = existsSync("C:/Windows/Fonts/malgun.ttf");
const LONG = "아주 긴 가지 글: ".concat("가나다라마바사 ABC xyz 0123 ".repeat(9)).slice(0, 199).concat("끝");

type Parsed = { pages: number; text: string; origins: [number, number][]; width: number; height: number; links: { url: string; rect: number[] }[]; title: string; author: string };

async function parse(buf: Buffer): Promise<Parsed> {
  const task = getDocument({ data: new Uint8Array(buf), useSystemFonts: false });
  const pdf = await task.promise;
  const page = await pdf.getPage(1);
  const content = await page.getTextContent();
  const text = content.items.map((i) => ("str" in i ? i.str : "")).join("");
  const origins = content.items.flatMap((i) => ("str" in i && i.str ? [[i.transform[4], i.transform[5]] as [number, number]] : []));
  const annots = (await page.getAnnotations()) as { subtype: string; url?: string; rect: number[] }[];
  const meta = (await pdf.getMetadata()).info as { Title?: string; Author?: string };
  const [, , width, height] = page.view;
  const out = {
    pages: pdf.numPages,
    text,
    origins,
    width,
    height,
    links: annots.filter((a) => a.subtype === "Link").map((a) => ({ url: a.url ?? "", rect: a.rect })),
    title: meta.Title ?? "",
    author: meta.Author ?? "",
  };
  await task.destroy();
  return out;
}

const squash = (s: string) => s.replace(/\s+/g, "");
/** Every text item starts on the page (pdfjs also extracts text that lies outside it). */
function expectTextOnPage(p: Parsed) {
  expect(p.origins.length).toBeGreaterThan(0);
  for (const [x, y] of p.origins) expect(x >= 0 && x <= p.width && y >= 0 && y <= p.height, `text at ${x},${y}`).toBe(true);
}
const flat = (t: TreeNode): TreeNode[] => [t, ...t.children.flatMap(flat)];

function build(outline: string, edit?: (doc: Y.Doc, t: TreeNode) => void): TreeNode {
  const doc = new Y.Doc();
  fromOutline(doc, outline);
  edit?.(doc, getTree(doc));
  return getTree(doc);
}

const SAMPLE = ["- 중심 주제", "  - 가지 하나", "    - 손자 A", "    - 손자 B", "  - 가지 둘", "    - 손자 C", "  - 가지 셋", "    - 손자 D", "      - 증손 D1"].join("\n");

describe("textRuns", () => {
  it("omits emoji and keeps only characters a font can draw", () => {
    const runs = textRuns("가격 ₩1,000 漢字 🚀 ⭐ ❤️ 👍🏽 🇰🇷 끝", 500);
    const joined = runs.map((r) => r.text).join("");
    expect(joined).toContain("₩1,000");
    expect(joined).toContain("끝");
    for (const e of ["🚀", "⭐", "❤", "👍", "🇰"]) expect(joined).not.toContain(e);
    if (HAS_MALGUN) expect(joined).toContain("漢字");
    for (const r of runs) for (const ch of r.text) expect(r.font.hasGlyphForCodePoint(ch.codePointAt(0)!), `glyph for ${ch}`).toBe(true);
  });
});

describe("pdfLayout", () => {
  it("sizes boxes to their full text (no cap) and never overlaps them", () => {
    const tree = build(SAMPLE, (doc, t) => {
      addChild(doc, t.children[0].id, LONG);
      updateNode(doc, t.children[1].id, { checked: true, note: "메모", link: "https://example.com/a" });
    });
    const lay = pdfLayout(tree);
    const long = lay.nodes.find((n) => n.text === LONG)!;
    expect(long).toBeTruthy();
    const t = nodeTypography(long.depth);
    expect(long.textWidth).toBeGreaterThan(BASE.maxWidth); // wider than the screen's cap
    expect(long.rect.w).toBeGreaterThanOrEqual(long.textWidth + 2 * t.padX);
    for (const n of lay.nodes) expect(n.rect.w + 0.01).toBeGreaterThanOrEqual(n.contentWidth);
    const rects = lay.nodes.map((n) => n.rect);
    for (let i = 0; i < rects.length; i++)
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i];
        const b = rects[j];
        const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
        expect(overlap, `${lay.nodes[i].text} / ${lay.nodes[j].text}`).toBe(false);
      }
  });

  it.each(LAYOUT_KINDS)("never overlaps boxes in the %s layout with long labels at every depth", (kind: LayoutKind) => {
    const tree = build(SAMPLE, (doc, t) => {
      updateNode(doc, t.id, { text: LONG });
      addChild(doc, t.id, LONG);
      addChild(doc, t.children[1].id, LONG);
      addChild(doc, t.children[0].children[0].id, LONG);
      if (kind === "both" || kind === "radial") updateNode(doc, t.id, { layout: kind });
      else for (const c of t.children) updateNode(doc, c.id, { layout: kind });
    });
    const lay = pdfLayout(tree);
    expect(lay.nodes).toHaveLength(flat(tree).length);
    for (let i = 0; i < lay.nodes.length; i++)
      for (let j = i + 1; j < lay.nodes.length; j++) {
        const a = lay.nodes[i].rect;
        const b = lay.nodes[j].rect;
        const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
        expect(overlap, `${kind}: ${lay.nodes[i].text.slice(0, 20)} / ${lay.nodes[j].text.slice(0, 20)}`).toBe(false);
      }
  });

  it("uses the screen's whitespace rule (tabs and runs of spaces become one space)", () => {
    const tree = build("- 루트", (doc, t) => addChild(doc, t.id, "앞\t\t뒤   끝"));
    expect(pdfLayout(tree).nodes.map((n) => n.text)).toContain("앞 뒤 끝");
  });

  it("expands collapsed branches", () => {
    const tree = build(SAMPLE, (doc, t) => updateNode(doc, t.children[0].id, { collapsed: true }));
    const lay = pdfLayout(tree);
    expect(lay.nodes).toHaveLength(flat(tree).length);
  });
});

describe("mapToPdf", () => {
  it("is one page sized to the map with every label as text, title and author", async () => {
    const tree = build(SAMPLE, (doc, t) => addChild(doc, t.children[2].id, LONG));
    const buf = await mapToPdf("내 맵 제목", tree);
    expect(buf.subarray(0, 5).toString()).toBe("%PDF-");
    const p = await parse(buf);
    expect(p.pages).toBe(1);
    for (const n of flat(tree)) expect(squash(p.text), n.text).toContain(squash(n.text));
    expectTextOnPage(p);
    const lay = pdfLayout(tree);
    expect(p.width).toBeCloseTo(lay.page.width, 1);
    expect(p.height).toBeCloseTo(lay.page.height, 1);
    expect(lay.page.width).toBeCloseTo(lay.bounds.w + 96, 1);
    expect(lay.page.scale).toBe(1);
    expect(p.title).toBe("내 맵 제목");
    expect(p.author).toBe(brand.exportAuthor);
  });

  it("draws emoji/漢字/₩ text without crashing and without emoji", async () => {
    const tree = build("- 루트\n  - 가격 ₩1,000 漢字 🚀 끝", (doc, t) => updateNode(doc, t.children[0].id, { emoji: "⭐" }));
    const p = await parse(await mapToPdf("기호", tree));
    expect(p.text).toContain("₩1,000");
    expect(p.text).toContain("끝");
    expect(p.text).not.toContain("🚀");
    expect(p.text).not.toContain("⭐");
    if (HAS_MALGUN) expect(p.text).toContain("漢字");
  });

  it.each(LAYOUT_KINDS)("renders a map in the %s layout", async (kind: LayoutKind) => {
    const tree = build(SAMPLE, (doc, t) => {
      if (kind === "both" || kind === "radial") updateNode(doc, t.id, { layout: kind });
      else for (const c of t.children) updateNode(doc, c.id, { layout: kind });
    });
    const p = await parse(await mapToPdf(kind, tree));
    expect(p.pages).toBe(1);
    for (const n of flat(tree)) expect(squash(p.text)).toContain(squash(n.text));
  });

  it("runs exports one at a time, in order, and a failed one does not block the next", async () => {
    const tree = build(SAMPLE);
    const order: string[] = [];
    const broken = { ...tree, children: null } as unknown as TreeNode;
    const jobs = [
      mapToPdf("하나", tree).then(() => order.push("a")),
      mapToPdf("깨짐", broken).then(
        () => order.push("b-ok"),
        () => order.push("b-err"),
      ),
      mapToPdf("셋", tree).then(() => order.push("c")),
    ];
    await Promise.all(jobs);
    expect(order).toEqual(["a", "b-err", "c"]);
  });

  it("adds link annotations only for safe links", async () => {
    const tree = build("- 루트\n  - 안전\n  - 위험", (doc, t) => {
      updateNode(doc, t.children[0].id, { link: "https://example.com/x" });
      updateNode(doc, t.children[1].id, { link: "javascript:alert(1)" });
    });
    const p = await parse(await mapToPdf("링크", tree));
    expect(p.links.map((l) => l.url)).toEqual(["https://example.com/x"]);
  });

  it("scales a map taller than the page limit down onto one page", async () => {
    const tree = build("- 큰 루트", (doc, t) => {
      updateNode(doc, t.id, { layout: "both" });
      for (let i = 0; i < 520; i++) addChild(doc, t.id, `가지 ${i}`);
      updateNode(doc, getTree(doc).children[300].id, { link: "https://example.com/deep" });
    });
    const lay = pdfLayout(tree);
    expect(lay.bounds.h + 96).toBeGreaterThan(MAX_PAGE_SIDE);
    expect(lay.page.scale).toBeLessThan(1);
    const p = await parse(await mapToPdf("큰 맵", tree));
    expect(p.pages).toBe(1);
    expect(Math.max(p.width, p.height)).toBeLessThanOrEqual(MAX_PAGE_SIDE + 0.5);
    expect(p.height).toBeCloseTo(MAX_PAGE_SIDE, 0);
    for (const n of flat(tree)) expect(squash(p.text)).toContain(squash(n.text));
    expectTextOnPage(p);
    expect(p.links).toHaveLength(1);
    const [x1, y1, x2, y2] = p.links[0].rect;
    for (const v of [x1, x2]) expect(v >= 0 && v <= p.width, `x ${v}`).toBe(true);
    for (const v of [y1, y2]) expect(v >= 0 && v <= p.height, `y ${v}`).toBe(true);
    // the link covers its (scaled) node box
    const node = lay.nodes.find((n) => n.link)!;
    const s = lay.page.scale;
    expect(Math.abs(x2 - x1)).toBeCloseTo(node.rect.w * s, 1);
    expect(Math.abs(y2 - y1)).toBeCloseTo(node.rect.h * s, 1);
    expect(Math.min(x1, x2)).toBeCloseTo((node.rect.x - lay.bounds.x + 48) * s, 1);
    expect(Math.min(y1, y2)).toBeCloseTo(p.height - (node.rect.y - lay.bounds.y + 48 + node.rect.h) * s, 1);
  });

  it("exports a 300+ node mixed-layout map quickly", async () => {
    const kinds: (LayoutKind | null)[] = ["right", "fishbone", "org", "flow", null, "right"];
    const tree = build("- 큰 맵", (doc, t) => {
      for (let b = 0; b < 6; b++) {
        const br = addChild(doc, t.id, `가지 ${b}`);
        if (kinds[b]) updateNode(doc, br, { layout: kinds[b] });
        for (let c = 0; c < 7; c++) {
          const ch = addChild(doc, br, `가지 ${b}-${c} 내용`);
          for (let g = 0; g < 6; g++) addChild(doc, ch, `손자 ${b}-${c}-${g}`);
        }
      }
    });
    expect(flat(tree).length).toBeGreaterThanOrEqual(300);
    const t0 = performance.now();
    const buf = await mapToPdf("큰 맵", tree);
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(5000);
    const p = await parse(buf);
    expect(p.pages).toBe(1);
    for (const n of flat(tree)) expect(squash(p.text)).toContain(squash(n.text));
  });
});
