# PDF 내보내기 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** 맵을 벡터 PDF로 내보낸다. 큰 맵도 확대하면 글자가 선명하다 (PNG는 큰 맵에서 글자가 작고 확대하면 뭉개짐).

**Architecture:** Server-side, like the Word/PPT/한글 exports: `exportMap(..., "pdf")` → `src/server/export/pdf.ts` `mapToPdf(title, tree): Promise<Buffer>`. Layout via the same pure `layoutMap` (`src/lib/mindmap/layouts`) with a server-side `nodeWidth` measured from the embedded font. Drawing with **PDFKit** (`pdfkit`, new dependency; docs: ctx7 `/websites/pdfkit`), fonts from the installed `pretendard` package (`node_modules/pretendard/dist/public/static/alternative/Pretendard-{Regular,Medium,SemiBold,Bold}.ttf`, OFL), embedded as subsets.

**Spec:** user 2026-12-02: 「맵을 png로 내보낼 때 맵이 크면 글자가 너무 작아 확대하면 깨진다」 → 「이미지가 아니라 PDF로 내보내기 하자」.

## Global Constraints

- Text is real PDF text (selectable/searchable), never a raster image of the map.
- **No truncation:** every node's full text is drawn. The PDF measurer lifts the screen's `BASE.maxWidth`/`rootMaxWidth` cap (single line, width = measured text + padding, same min widths). Measure and draw with the same font file so boxes fit their text.
- Same geometry as the screen otherwise: `BASE` heights/gaps at scale 1, `nodeTypography(depth)` sizes/weights/padding, every layout kind (both, right, fishbone, org, radial, flow), edges via `routeOf`/`pathD` (incl. plain `curve` = React Flow default bezier — reproduce it), spines via `spineD`.
- Whole map, collapsed branches expanded (same as the other server exports). `MAX_EXPORT_NODES` applies.
- Colours: white theme only, fixed hex values (reuse/extend `export/common.ts` THEME; branch-1..6 colours = the white-theme values from globals.css). Flag reasons are NOT exported (earlier decision). Recent-edit highlights not exported.
- Node extras: checkbox drawn (checked/unchecked), link → PDF link annotation on the node box (only `safeLink` URLs), note → small note marker. Lucide icons and uploaded images optional for v1 (PDFKit takes PNG/JPEG only; skip others).
- **Glyph coverage:** per character, Pretendard first; if missing, fall back to `C:/Windows/Fonts/malgun.ttf` when that file exists; else drop the character. Emoji (the node `emoji` field and emoji in text) are omitted, not drawn as boxes/tofu. Width measurement uses the same per-character choice.
- Page: one page sized to the map + 48pt margin (1px = 1pt). If a side exceeds 14,000pt, scale the whole drawing down to fit (vector, no quality loss). Document title = map title; author "STvision Mindmap".
- Menu: add 「PDF」 (hint `.pdf`, 「크게 확대해도 선명」) to ExportMenu next to the others. Leave the existing PNG item as is.
- Route/filename/content-type follow the existing export route (`application/pdf`, `${safeName}.pdf`), same auth (view access).
- PDFKit must work in the built app: add `pdfkit` (and `fontkit` if needed) to `serverExternalPackages` in next.config.ts if it reads data files from its package folder; verify with the `.next-e2e` build, not only vitest.

## Review Focus

1. A large map (≥300 nodes, mixed layouts) exports in reasonable time (< 5 s) and the PDF is a single page with all labels present as extractable text.
2. Long node text (200 chars) is drawn in full; the box contains it (no overlap with siblings).
3. Text with emoji, 漢字 and ₩ renders without tofu boxes and without crashing.
4. Map larger than 14,000pt on a side is scaled to fit, not clipped.
5. A viewer without edit rights can export; a non-member gets 404, as with the other formats.

---

### Task 1: PDF export

**Files:** `src/server/export/pdf.ts` (new), `src/server/export/index.ts` (format `pdf`), `src/components/mindmap/ExportMenu.tsx`, possibly a shared pure width helper extracted from `src/components/mindmap/nodeVisuals.ts` (keep the client behaviour unchanged), `next.config.ts`, `package.json`.
**Tests:** `tests/server/export-pdf.test.ts` (or the folder the other export tests use): parse the output (e.g. with `pdfjs-dist` or a light text extraction already in devDeps — check first; add a devDependency only if needed) and assert labels incl. a 200-char label in full, emoji/漢字/₩ case, page size and scale-down case, every layout kind renders without throwing. Route test for `format=pdf` auth. e2e: ExportMenu 「PDF」 downloads a `.pdf` whose first bytes are `%PDF`.

- [ ] Step 1: tests → FAIL; implement `mapToPdf` → PASS.
- [ ] Step 2: wire format + menu + route test.
- [ ] Step 3: vitest all, tsc; pre-build `.next-e2e`; e2e export + editor at 4 workers. Render one sample PDF of a large mixed-layout map to PNG (any local tool) for the report, white theme, at 100% and zoomed 400% on a corner, to show the text stays sharp.
- [ ] Step 4: commit `feat(export): vector PDF export of the whole map`.
