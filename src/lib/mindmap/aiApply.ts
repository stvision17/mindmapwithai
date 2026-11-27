import * as Y from "yjs";
import { AppError } from "@/server/errors";
import { addChild, getTree, moveNode, updateNode, type TreeNode } from "./doc";
import { findInTree, parseOutline } from "./outline";

/** 가지 확장: adds each idea as a child of `parentId`, in order. Call inside one transaction. */
export function applyExpand(doc: Y.Doc, parentId: string, ideas: string[]): string[] {
  const ids: string[] = [];
  doc.transact(() => {
    for (const text of ideas) ids.push(addChild(doc, parentId, text));
  });
  return ids;
}

/**
 * 가지 정리: rebuilds the branch under `branchId` from an outline whose first line is the
 * branch itself. Existing descendants are reused by exact text (so their decorations,
 * notes and comments stay attached); outline items without a match become new nodes.
 * Nodes are placed in outline (pre-order) order, so a parent is always placed before its
 * children and a move can never create a cycle.
 */
export function applyOrganize(doc: Y.Doc, branchId: string, outline: string): void {
  const items = parseOutline(outline).slice(1);
  const found = findInTree(getTree(doc), branchId);
  if (!found) throw new AppError("NOT_FOUND", "node not found");

  const pool = new Map<string, string[]>(); // text -> unused descendant ids (pre-order)
  const collect = (n: TreeNode) => {
    for (const c of n.children) {
      const t = c.text.replace(/\s+/g, " ").trim();
      const list = pool.get(t);
      if (list) list.push(c.id);
      else pool.set(t, [c.id]);
      collect(c);
    }
  };
  collect(found.node);

  doc.transact(() => {
    const stack: string[] = [branchId]; // stack[d] = latest placed node at depth d (0 = branch)
    for (const item of items) {
      const depth = Math.max(1, Math.min(item.depth, stack.length));
      stack.length = depth;
      const parentId = stack[depth - 1];
      const reuse = pool.get(item.text)?.shift();
      let id: string;
      if (reuse) {
        moveNode(doc, reuse, parentId, Number.MAX_SAFE_INTEGER);
        id = reuse;
      } else {
        id = addChild(doc, parentId, item.text);
      }
      stack[depth] = id;
    }
    updateNode(doc, branchId, { collapsed: false });
  });
}
