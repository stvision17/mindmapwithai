import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import PDFDocument from "pdfkit";
import * as fontkit from "fontkit";
import type { TreeNode } from "@/lib/mindmap/doc";
import { layoutMap, pathD, routeOf, sideMid, spineD, type EdgeSpec, type Point, type Rect, type Side, type SpineSpec } from "@/lib/mindmap/layouts";
import { BASE, NODE_EXTRA, TEXT_SLACK, nodeTypography } from "@/lib/mindmap/nodeMetrics";
import { safeLink } from "@/lib/mindmap/links";
import { MAP_THEME, clean, oneLine } from "./common";
import { brand } from "@/brand";

/**
 * Vector PDF of the whole map: the editor's layout (same `layoutMap`, white theme), with real
 * text in embedded Pretendard subsets. Boxes are sized to their full text (no truncation);
 * one page of the map's size (1px = 1pt) plus a margin, scaled down past MAX_PAGE_SIDE.
 */

export const PAGE_MARGIN = 48;
export const MAX_PAGE_SIDE = 14_000;

// ---------------------------------------------------------------- fonts

type Font = fontkit.Font;
type Weight = 400 | 500 | 600 | 700;
const WEIGHT_FILE: Record<Weight, string> = { 400: "Regular", 500: "Medium", 600: "SemiBold", 700: "Bold" };
const FALLBACK_FILE = "C:/Windows/Fonts/malgun.ttf";

type Fonts = { main: Record<Weight, Font>; fallback: Font | null };
let fontCache: Fonts | null = null;

function openFont(file: string): Font {
  const f = fontkit.create(readFileSync(/*turbopackIgnore: true*/ file));
  if (!("layout" in f)) throw new Error(`not a single font: ${file}`);
  return f;
}

/** Parsed once per process; the production server runs from the repo root. */
function fonts(): Fonts {
  if (fontCache) return fontCache;
  const dir = path.join(/*turbopackIgnore: true*/ process.cwd(), "node_modules", "pretendard", "dist", "public", "static", "alternative");
  const main = {} as Record<Weight, Font>;
  for (const w of [400, 500, 600, 700] as Weight[]) main[w] = openFont(path.join(dir, `Pretendard-${WEIGHT_FILE[w]}.ttf`));
  let fallback: Font | null = null;
  try {
    if (existsSync(/*turbopackIgnore: true*/ FALLBACK_FILE)) fallback = openFont(FALLBACK_FILE);
  } catch (e) {
    // Once per process (the result is cached): 漢字 and other non-Pretendard glyphs will be left out.
    console.warn(`[export/pdf] fallback font ${FALLBACK_FILE} failed to load; characters Pretendard lacks are omitted`, e);
    fallback = null;
  }
  fontCache = { main, fallback };
  return fontCache;
}

const fontKey = (f: Font, fs: Fonts): string => {
  if (f === fs.fallback) return "fallback";
  for (const w of [400, 500, 600, 700] as Weight[]) if (fs.main[w] === f) return `p${w}`;
  throw new Error("unknown font");
};

// A grapheme with any of these is an emoji (sequence) and is left out.
const EMOJI = /\p{Emoji_Presentation}|\p{Regional_Indicator}|[\u200d\ufe0f\u20e3]|[\u{1f3fb}-\u{1f3ff}]|[\u{e0020}-\u{e007f}]/u;
const segmenter = new Intl.Segmenter("ko", { granularity: "grapheme" });

export type TextRun = { text: string; font: Font };

/**
 * `text` split into runs per font: Pretendard (at `weight`) where it has the glyphs, else
 * Malgun Gothic when installed, else the character is dropped. Emoji are dropped.
 */
export function textRuns(text: string, weight: number): TextRun[] {
  const fs = fonts();
  const main = fs.main[(weight in WEIGHT_FILE ? weight : 500) as Weight];
  const runs: TextRun[] = [];
  for (const { segment } of segmenter.segment(text)) {
    if (EMOJI.test(segment)) continue;
    const cps = Array.from(segment, (c) => c.codePointAt(0)!);
    const font = cps.every((c) => main.hasGlyphForCodePoint(c))
      ? main
      : fs.fallback && cps.every((c) => fs.fallback!.hasGlyphForCodePoint(c))
        ? fs.fallback
        : null;
    if (!font) continue;
    const last = runs[runs.length - 1];
    if (last && last.font === font) last.text += segment;
    else runs.push({ text: segment, font });
  }
  return runs;
}

const runWidth = (r: TextRun, size: number) => (r.font.layout(r.text).advanceWidth / r.font.unitsPerEm) * size;

// ---------------------------------------------------------------- layout

export type PdfNode = {
  id: string;
  /** The node's text on one line (what is drawn, before dropping emoji / missing glyphs). */
  text: string;
  depth: number;
  hue: string;
  rect: Rect;
  /** The side the incoming line attaches to (the stripe of depth ≥ 2 nodes). */
  inSide: Side;
  runs: TextRun[];
  placeholder: boolean;
  textWidth: number;
  /** Width the content needs: text, padding and the checkbox / note / link marks. */
  contentWidth: number;
  checked: boolean | null;
  note: boolean;
  link: string | null;
};

export type PdfLayout = {
  nodes: PdfNode[];
  edges: EdgeSpec[];
  spines: SpineSpec[];
  /** The drawing's extent in layout coordinates (boxes, lines). */
  bounds: Rect;
  /** Page size in points and the drawing's scale (1 unless the map is larger than MAX_PAGE_SIDE). */
  page: { width: number; height: number; scale: number };
};

const uncollapse = (n: TreeNode): TreeNode => ({ ...n, collapsed: false, children: n.children.map(uncollapse) });

const BRANCH_KEY = /^branch-([1-6])$/;
const colorOf = (key: string | null): string | null => {
  const m = key ? BRANCH_KEY.exec(key) : null;
  return m ? MAP_THEME.branches[Number(m[1]) - 1] : null;
};

/** Lays out the whole map (collapsed branches expanded) with boxes sized to their full text. */
export function pdfLayout(input: TreeNode): PdfLayout {
  const tree = uncollapse(input);
  const info = new Map<string, { node: TreeNode; depth: number; hue: string }>();
  const walk = (n: TreeNode, depth: number, hue: string) => {
    info.set(n.id, { node: n, depth, hue });
    n.children.forEach((c, i) => walk(c, depth + 1, colorOf(c.color) ?? (depth === 0 ? MAP_THEME.branches[i % 6] : hue)));
  };
  walk(tree, 0, colorOf(tree.color) ?? MAP_THEME.primary);

  const measured = new Map<string, Omit<PdfNode, "rect" | "inSide">>();
  for (const [id, { node, depth, hue }] of info) {
    const t = nodeTypography(depth);
    const text = clean(node.text).replace(/\s+/g, " ").trim(); // the screen's label rule
    const placeholder = !text;
    const runs = textRuns(placeholder ? (depth === 0 ? "중심 주제" : "새 생각") : text, placeholder ? 400 : t.weight);
    const textWidth = runs.reduce((s, r) => s + runWidth(r, t.size), 0);
    const link = safeLink(node.link);
    let content = textWidth + 2 * t.padX + TEXT_SLACK;
    if (node.checked !== null) content += NODE_EXTRA.checkbox;
    if (node.note) content += NODE_EXTRA.note;
    if (link) content += NODE_EXTRA.link;
    measured.set(id, { id, text, depth, hue, runs, placeholder, textWidth, contentWidth: content, checked: node.checked, note: !!node.note, link });
  }
  const width = (n: TreeNode) => {
    const m = measured.get(n.id)!;
    return Math.ceil(Math.max(m.depth === 0 ? BASE.rootMinWidth : BASE.minWidth, m.contentWidth));
  };
  const lay = layoutMap(tree, { nodeWidth: width, nodeHeight: BASE.height, rootHeight: BASE.rootHeight, hGap: BASE.hGap, vGap: BASE.vGap });

  const inSides = new Map<string, Side>();
  for (const e of lay.edges) inSides.set(e.to, e.toSide);
  const nodes: PdfNode[] = [];
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  const extend = (p: Point) => {
    x0 = Math.min(x0, p.x);
    y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x);
    y1 = Math.max(y1, p.y);
  };
  for (const [id, m] of measured) {
    const rect = lay.positions[id];
    if (!rect) continue;
    nodes.push({ ...m, rect, inSide: inSides.get(id) ?? "left" });
    extend(rect);
    extend({ x: rect.x + rect.w, y: rect.y + rect.h });
  }
  for (const e of lay.edges) {
    const from = lay.positions[e.from];
    const to = lay.positions[e.to];
    if (from && to) for (const p of routeOf(e, from, to)) extend(p);
  }
  for (const s of lay.spines) for (const p of s.points) extend(p);
  const bounds = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  const fullW = bounds.w + 2 * PAGE_MARGIN;
  const fullH = bounds.h + 2 * PAGE_MARGIN;
  const scale = Math.min(1, MAX_PAGE_SIDE / fullW, MAX_PAGE_SIDE / fullH);
  return { nodes, edges: lay.edges, spines: lay.spines, bounds, page: { width: fullW * scale, height: fullH * scale, scale } };
}

// ---------------------------------------------------------------- drawing

const ICON = {
  check: ["M20 6 9 17l-5-5"],
  note: ["M21 9a2.4 2.4 0 0 0-.706-1.706l-3.588-3.588A2.4 2.4 0 0 0 15 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2z", "M15 3v5a1 1 0 0 0 1 1h5"],
  link: ["M15 3h6v6", "M10 14 21 3", "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"],
};
const GAP = 6.4; // the node's flex gap (0.4rem)

/** `hex` mixed with white: `share` of the colour (CSS color-mix with the white card). */
function tint(hex: string, share: number): string {
  const v = parseInt(hex.slice(1), 16);
  const ch = (s: number) => Math.round(((v >> s) & 255) * share + 255 * (1 - share));
  return `#${((ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).padStart(6, "0")}`;
}

/** A lucide icon (24×24, stroke 2) at `size` with its top-left at (x, y). */
function icon(doc: PDFKit.PDFDocument, paths: string[], x: number, y: number, size: number, color: string, opacity: number, width = 2) {
  doc.save();
  doc.translate(x, y).scale(size / 24);
  doc.lineWidth(width).lineCap("round").lineJoin("round").strokeOpacity(opacity);
  for (const d of paths) doc.path(d).stroke(color);
  doc.restore();
}

function drawEdge(doc: PDFKit.PDFDocument, e: EdgeSpec, from: Rect, to: Rect, hue: string, sw: number) {
  const t = sideMid(to, e.toSide);
  const pts = e.points ?? [sideMid(from, e.fromSide)];
  const d = pathD(e, pts, t, 6 * (sw / 2));
  if (!d) return;
  doc.path(d).lineWidth(sw).lineCap("round").lineJoin("round").stroke(hue);
  if (e.style !== "arrow") return;
  // React Flow's ArrowClosed marker: 12.5 × 12.5 per stroke width over a 20-unit viewBox.
  const route = routeOf(e, from, to);
  let i = route.length - 2;
  while (i >= 0 && Math.hypot(route[i].x - t.x, route[i].y - t.y) < 0.01) i--;
  if (i < 0) return;
  const len = Math.hypot(t.x - route[i].x, t.y - route[i].y);
  const ux = (t.x - route[i].x) / len;
  const uy = (t.y - route[i].y) / len;
  const k = 0.625 * sw;
  const bx = t.x - ux * 5 * k;
  const by = t.y - uy * 5 * k;
  doc
    .polygon([t.x, t.y], [bx - uy * 4 * k, by + ux * 4 * k], [bx + uy * 4 * k, by - ux * 4 * k])
    .lineWidth(k)
    .lineJoin("round")
    .fillAndStroke(hue, hue);
}

function drawNode(doc: PDFKit.PDFDocument, n: PdfNode, fs: Fonts) {
  const { x, y, w, h } = n.rect;
  const cy = y + h / 2;
  const t = nodeTypography(n.depth);
  const isRoot = n.depth === 0;
  if (isRoot) doc.roundedRect(x, y, w, h, 16).fill(n.hue);
  else if (n.depth === 1) {
    doc.roundedRect(x + 0.75, y + 0.75, w - 1.5, h - 1.5, 11.25).fill(tint(n.hue, 0.15));
    doc.save();
    doc.roundedRect(x + 0.75, y + 0.75, w - 1.5, h - 1.5, 11.25).lineWidth(1.5).strokeOpacity(0.55).stroke(n.hue);
    doc.restore();
  } else {
    doc.roundedRect(x + 0.5, y + 0.5, w - 1, h - 1, 7.5).lineWidth(1).fillAndStroke(MAP_THEME.card, MAP_THEME.border);
    const s = 3;
    const side = n.inSide;
    if (side === "left" || side === "right") {
      const sx = side === "left" ? x + 1 : x + w - 1 - s;
      doc.roundedRect(sx, y + h * 0.22, s, h * 0.56, s / 2).fill(n.hue);
    } else {
      const sy = side === "top" ? y + 1 : y + h - 1 - s;
      doc.roundedRect(x + w * 0.22, sy, w * 0.56, s, s / 2).fill(n.hue);
    }
  }

  const ink = isRoot ? MAP_THEME.onPrimary : MAP_THEME.text;
  let left = x + t.padX;
  let right = x + w - t.padX;
  if (n.checked !== null) {
    const bx = left;
    const by = cy - 10;
    if (n.checked) {
      doc.roundedRect(bx + 1, by + 1, 18, 18, 5).lineWidth(2).fillAndStroke(MAP_THEME.success, MAP_THEME.success);
      icon(doc, ICON.check, bx + 3, by + 3, 14, MAP_THEME.onPrimary, 1, 3);
    } else doc.roundedRect(bx + 1, by + 1, 18, 18, 5).lineWidth(2).fillAndStroke(MAP_THEME.card, MAP_THEME.input);
    left += 20 + GAP;
  }
  if (n.link) {
    icon(doc, ICON.link, right - 16, cy - 8, 16, ink, 0.75);
    right -= 16 + GAP;
  }
  if (n.note) {
    icon(doc, ICON.note, right - 16, cy - 8, 16, ink, 0.7);
    right -= 16 + GAP;
  }

  // Text on the CSS line box's baseline: the content area (ascent + descent) centred on the box.
  const main = fs.main[(n.placeholder ? 400 : t.weight) as Weight];
  const asc = main.ascent / main.unitsPerEm;
  const desc = -main.descent / main.unitsPerEm;
  const baseline = cy + ((asc - desc) / 2) * t.size;
  const muted = n.placeholder || n.checked === true;
  const color = isRoot && !n.placeholder ? ink : muted ? MAP_THEME.muted : ink;
  let px = isRoot ? Math.max(left, left + (right - left - n.textWidth) / 2) : left;
  const start = px;
  doc.fillColor(color);
  for (const r of n.runs) {
    doc.font(fontKey(r.font, fs)).fontSize(t.size).text(r.text, px, baseline, { lineBreak: false, baseline: "alphabetic" });
    px += runWidth(r, t.size);
  }
  if (n.checked === true && n.textWidth > 0) {
    const os2 = (main as unknown as { "OS/2"?: { yStrikeoutPosition?: number } })["OS/2"];
    const lift = os2?.yStrikeoutPosition ? (os2.yStrikeoutPosition / main.unitsPerEm) * t.size : t.size * 0.3;
    doc.moveTo(start, baseline - lift).lineTo(start + n.textWidth, baseline - lift).lineWidth(2).lineCap("butt").stroke(color);
  }
  if (n.link) doc.link(x, y, w, h, n.link);
}

// Generation is synchronous CPU work on the server process (≈1.5 s near MAX_EXPORT_NODES):
// exports run one at a time, so parallel requests queue instead of stacking their blocks.
let queue: Promise<unknown> = Promise.resolve();

/** The whole map as a one-page vector PDF. One at a time per process (see `queue`). */
export function mapToPdf(title: string, tree: TreeNode): Promise<Buffer> {
  const run = queue.then(() => renderPdf(title, tree));
  queue = run.catch(() => undefined);
  return run;
}

async function renderPdf(title: string, tree: TreeNode): Promise<Buffer> {
  const fs = fonts();
  const lay = pdfLayout(tree);
  const doc = new PDFDocument({ autoFirstPage: false, info: { Title: oneLine(title), Author: brand.exportAuthor } });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  // The already-parsed fontkit Font is passed (PDFKit accepts any object with `layout`, see
  // PDFFontFactory.open): fonts are parsed once per process, and measuring (`runWidth`) and
  // drawing use the very same font object. @types/pdfkit only types string | Buffer, hence the cast.
  for (const w of [400, 500, 600, 700] as Weight[]) doc.registerFont(`p${w}`, fs.main[w] as never);
  if (fs.fallback) doc.registerFont("fallback", fs.fallback as never);

  const { page, bounds } = lay;
  doc.addPage({ size: [page.width, page.height], margin: 0 });
  doc.rect(0, 0, page.width, page.height).fill(MAP_THEME.background);
  doc.save();
  doc.transform(page.scale, 0, 0, page.scale, (PAGE_MARGIN - bounds.x) * page.scale, (PAGE_MARGIN - bounds.y) * page.scale);

  const byId = new Map(lay.nodes.map((n) => [n.id, n]));
  for (const e of lay.edges) {
    const from = byId.get(e.from);
    const to = byId.get(e.to);
    if (from && to) drawEdge(doc, e, from.rect, to.rect, to.hue, to.depth === 1 ? 3 : 2);
  }
  for (const s of lay.spines) {
    const owner = byId.get(s.owner);
    if (!owner || s.points.length < 2) continue;
    doc.path(spineD(s.points)).lineWidth(s.shape === "fishbone" ? 3.5 : 2.5).lineCap("round").stroke(owner.hue);
  }
  for (const n of lay.nodes) drawNode(doc, n, fs);
  doc.restore();
  doc.end();
  return done;
}
