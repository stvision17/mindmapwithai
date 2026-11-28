import * as Y from "yjs";
import { AppError } from "@/server/errors";
import { addChild, getTree, initDoc, type LayoutKind, type TreeNode } from "./doc";

export type OutlineItem = { depth: number; text: string };

const oneLine = (text: string) => text.replace(/\s*[\r\n]+\s*/g, " ");

/** `- text` lines indented two spaces per level, starting at `node`. */
export function treeToOutline(node: TreeNode): string {
  const lines: string[] = [];
  const walk = (n: TreeNode, depth: number) => {
    lines.push(`${"  ".repeat(depth)}- ${oneLine(n.text)}`);
    for (const c of n.children) walk(c, depth + 1);
  };
  walk(node, 0);
  return lines.join("\n");
}

export function toOutline(doc: Y.Doc): string {
  return treeToOutline(getTree(doc));
}

/** Finds a node in the tree plus the texts on the way to it (root first, node last). */
export function findInTree(tree: TreeNode, id: string): { node: TreeNode; path: string[] } | null {
  const path: string[] = [];
  const walk = (n: TreeNode): TreeNode | null => {
    path.push(oneLine(n.text));
    if (n.id === id) return n;
    for (const c of n.children) {
      const hit = walk(c);
      if (hit) return hit;
    }
    path.pop();
    return null;
  };
  const node = walk(tree);
  return node ? { node, path } : null;
}

/** Parses a `- text` outline (two spaces per level) into flat items. */
export function parseOutline(outline: string): OutlineItem[] {
  const items: OutlineItem[] = [];
  for (const raw of outline.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const m = /^( *)-(?: (.*))?$/.exec(raw.trimEnd());
    if (!m) throw new AppError("VALIDATION", `invalid outline line: ${raw}`);
    items.push({ depth: Math.floor(m[1].length / 2), text: (m[2] ?? "").trim() });
  }
  return items;
}

/** Builds the tree of an empty document from a `- text` indented outline; `opts` go to `initDoc`. */
export function fromOutline(doc: Y.Doc, outline: string, opts?: { layout?: LayoutKind }): string {
  if (doc.getMap("meta").get("rootId")) {
    throw new AppError("VALIDATION", "document is not empty");
  }
  const items = parseOutline(outline);
  if (items.length === 0) throw new AppError("VALIDATION", "outline is empty");
  if (items[0].depth !== 0 || items.slice(1).some((i) => i.depth === 0)) {
    throw new AppError("VALIDATION", "outline must have exactly one root line");
  }

  let rootId = "";
  doc.transact(() => {
    rootId = initDoc(doc, items[0].text, opts);
    const stack: string[] = [rootId]; // stack[d] = id of the latest node at depth d
    for (const item of items.slice(1)) {
      const depth = Math.min(item.depth, stack.length); // no skipping levels
      stack.length = depth;
      stack[depth] = addChild(doc, stack[depth - 1], item.text);
    }
  });
  return rootId;
}
