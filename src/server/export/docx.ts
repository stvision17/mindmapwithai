import { AlignmentType, Document, HeadingLevel, LevelFormat, Packer, Paragraph, TextRun } from "docx";
import type { TreeNode } from "@/lib/mindmap/doc";
import { THEME, nodeLabel, noteLines, oneLine } from "./common";
import { brand } from "@/brand";

const FONT = "Malgun Gothic";
const HEADINGS = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3];

/** Title, then the root as Heading 1, levels 1-2 as Headings 2-3 and deeper levels as bullets. */
export async function mapToDocx(title: string, tree: TreeNode): Promise<Buffer> {
  const out: Paragraph[] = [
    new Paragraph({
      heading: HeadingLevel.TITLE,
      alignment: AlignmentType.LEFT,
      children: [new TextRun({ text: oneLine(title), bold: true, color: THEME.primary, font: FONT, size: 44 })],
    }),
  ];
  const notes = (n: TreeNode, indent: number) => {
    const lines = noteLines(n);
    if (!lines.length) return;
    out.push(
      new Paragraph({
        indent: { left: indent },
        children: lines.map((l, i) => new TextRun({ text: l, italics: true, color: THEME.muted, font: FONT, break: i ? 1 : 0 })),
      }),
    );
  };
  const walk = (n: TreeNode, depth: number) => {
    if (depth < HEADINGS.length) {
      out.push(new Paragraph({ heading: HEADINGS[depth], children: [new TextRun({ text: nodeLabel(n), font: FONT })] }));
      notes(n, 0);
    } else {
      const level = Math.min(depth - HEADINGS.length, 7);
      out.push(
        new Paragraph({
          numbering: { reference: "bullets", level },
          children: [new TextRun({ text: nodeLabel(n), font: FONT })],
        }),
      );
      notes(n, 720 * (level + 1));
    }
    for (const c of n.children) walk(c, depth + 1);
  };
  walk(tree, 0);

  const bulletLevels = Array.from({ length: 8 }, (_, level) => ({
    level,
    format: LevelFormat.BULLET,
    text: level % 2 ? "–" : "•",
    alignment: AlignmentType.LEFT,
    style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } },
  }));
  const doc = new Document({
    creator: brand.exportAuthor,
    title: oneLine(title),
    numbering: { config: [{ reference: "bullets", levels: bulletLevels }] },
    styles: { default: { document: { run: { font: FONT, size: 22 } } } },
    sections: [{ children: out }],
  });
  return Packer.toBuffer(doc);
}
