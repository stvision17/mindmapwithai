import * as Y from "yjs";
import { AppError } from "@/server/errors";
import { addChild, getTree, initDoc, type TreeNode } from "./doc";

export function toOutline(doc: Y.Doc): string {
  const lines: string[] = [];
  const walk = (n: TreeNode, depth: number) => {
    lines.push(`${"  ".repeat(depth)}- ${n.text.replace(/\s*[\r\n]+\s*/g, " ")}`);
    for (const c of n.children) walk(c, depth + 1);
  };
  walk(getTree(doc), 0);
  return lines.join("\n");
}

/** Builds the tree of an empty document from a `- text` indented outline. */
export function fromOutline(doc: Y.Doc, outline: string): string {
  if (doc.getMap("meta").get("rootId")) {
    throw new AppError("VALIDATION", "document is not empty");
  }
  const items: { depth: number; text: string }[] = [];
  for (const raw of outline.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const m = /^( *)-(?: (.*))?$/.exec(raw.trimEnd());
    if (!m) throw new AppError("VALIDATION", `invalid outline line: ${raw}`);
    items.push({ depth: Math.floor(m[1].length / 2), text: (m[2] ?? "").trim() });
  }
  if (items.length === 0) throw new AppError("VALIDATION", "outline is empty");
  if (items[0].depth !== 0 || items.slice(1).some((i) => i.depth === 0)) {
    throw new AppError("VALIDATION", "outline must have exactly one root line");
  }

  let rootId = "";
  doc.transact(() => {
    rootId = initDoc(doc, items[0].text);
    const stack: string[] = [rootId]; // stack[d] = id of the latest node at depth d
    for (const item of items.slice(1)) {
      const depth = Math.min(item.depth, stack.length); // no skipping levels
      stack.length = depth;
      stack[depth] = addChild(doc, stack[depth - 1], item.text);
    }
  });
  return rootId;
}
