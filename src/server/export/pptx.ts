import PptxGenJS from "pptxgenjs";
import type { TreeNode } from "@/lib/mindmap/doc";
import { THEME, nodeLabel, noteLines, oneLine } from "./common";
import { brand } from "@/brand";

const FONT = "Malgun Gothic";
const MAX_LINES = 12; // bullets per slide before continuing on the next one

type Line = { text: string; level: number; note?: boolean };

function branchLines(branch: TreeNode): Line[] {
  const lines: Line[] = noteLines(branch).map((text) => ({ text, level: 0, note: true }));
  const walk = (n: TreeNode, level: number) => {
    lines.push({ text: nodeLabel(n), level: Math.min(level, 4) });
    for (const l of noteLines(n)) lines.push({ text: l, level: Math.min(level + 1, 4), note: true });
    for (const c of n.children) walk(c, level + 1);
  };
  for (const c of branch.children) walk(c, 0);
  return lines;
}

/** Cover slide + one slide per first-level branch (long branches continue on extra slides). */
export async function mapToPptx(title: string, tree: TreeNode): Promise<Buffer> {
  const pptx = new PptxGenJS();
  pptx.layout = "LAYOUT_WIDE"; // 13.33 x 7.5 in
  pptx.title = oneLine(title);
  pptx.author = brand.exportAuthor;

  const cover = pptx.addSlide();
  cover.background = { color: THEME.primary };
  cover.addText(oneLine(title), { x: 0.8, y: 2.2, w: 11.7, h: 1.6, fontFace: FONT, fontSize: 40, bold: true, color: "FFFFFF", valign: "bottom" });
  cover.addText(nodeLabel(tree), { x: 0.8, y: 3.9, w: 11.7, h: 0.8, fontFace: FONT, fontSize: 22, color: THEME.primarySoft, valign: "top" });
  if (noteLines(tree).length) {
    cover.addText(noteLines(tree).join("\n"), { x: 0.8, y: 4.8, w: 11.7, h: 1.6, fontFace: FONT, fontSize: 14, italic: true, color: THEME.primarySoft, valign: "top" });
  }

  for (const branch of tree.children) {
    const lines = branchLines(branch);
    const pages: Line[][] = [];
    for (let i = 0; i < lines.length; i += MAX_LINES) pages.push(lines.slice(i, i + MAX_LINES));
    if (!pages.length) pages.push([]);
    pages.forEach((page, pi) => {
      const s = pptx.addSlide();
      s.background = { color: THEME.background };
      s.addShape("rect", { x: 0, y: 0, w: 13.33, h: 1.2, fill: { color: THEME.primary }, line: { color: THEME.primary } });
      s.addText(nodeLabel(branch) + (pi ? " (계속)" : ""), { x: 0.6, y: 0.1, w: 12.1, h: 1.0, fontFace: FONT, fontSize: 28, bold: true, color: "FFFFFF", valign: "middle", fit: "shrink" });
      if (page.length) {
        s.addText(
          page.map((l) => ({
            text: l.text,
            options: {
              bullet: l.note ? false : { indent: 18 },
              indentLevel: l.level,
              italic: !!l.note,
              color: l.note ? THEME.muted : THEME.text,
              fontFace: FONT,
              fontSize: l.level === 0 ? 20 : 17,
              breakLine: true,
            },
          })),
          { x: 0.7, y: 1.5, w: 11.9, h: 5.4, valign: "top", fit: "shrink" },
        );
      }
    });
  }
  return (await pptx.write({ outputType: "nodebuffer" })) as Buffer;
}
