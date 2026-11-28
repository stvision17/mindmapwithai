import * as Y from "yjs";
import { AppError } from "@/server/errors";
import { addChild, getTree, moveNode, updateNode, type TreeNode } from "./doc";
import { findInTree } from "./outline";

/** 가지 확장: adds each idea as a child of `parentId`, in order. Call inside one transaction. */
export function applyExpand(doc: Y.Doc, parentId: string, ideas: string[]): string[] {
  const ids: string[] = [];
  doc.transact(() => {
    for (const text of ideas) ids.push(addChild(doc, parentId, text));
  });
  return ids;
}

/**
 * One item of a 가지 정리 result, in pre-order; depth 0 = a direct child of the branch.
 * `id` = an existing node (reused, so its decorations, notes and comments stay); no `id` =
 * a new group label. `from` is set when the label was shortened: the text the AI saw.
 */
export type OrganizeItem = { depth: number; text: string; id?: string; from?: string };

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** Appends `원문: <text>` to a note, on its own line. */
export function withOriginal(note: string, original: string): string {
  const line = `원문: ${original}`;
  return note.trim() ? `${note.replace(/\s+$/, "")}\n${line}` : line;
}

/**
 * 가지 정리: rebuilds the branch under `branchId` from `items`. Existing nodes are reused by
 * id and placed in pre-order, so a parent is always placed before its children and a move
 * can never create a cycle. Collaborators may have changed the map since the AI saw it:
 * - an item whose node vanished or is no longer inside the branch is skipped (its children
 *   go to the skipped item's parent);
 * - a node the AI never saw is not touched (it stays under its current parent);
 * - a shortened label is written only if the node still has the text the AI saw, and the
 *   old text is kept in the note as `원문: …`.
 * Call inside one transaction (one undo step).
 */
export function applyOrganize(doc: Y.Doc, branchId: string, items: OrganizeItem[]): void {
  const found = findInTree(getTree(doc), branchId);
  if (!found) throw new AppError("NOT_FOUND", "node not found");

  const inside = new Map<string, TreeNode>(); // live descendants of the branch
  const collect = (n: TreeNode) => {
    for (const c of n.children) {
      inside.set(c.id, c);
      collect(c);
    }
  };
  collect(found.node);

  doc.transact(() => {
    const placed = new Set<string>();
    const stack: string[] = [branchId]; // stack[d] = parent for items at depth d (0 = branch)
    for (const item of items) {
      const d = Number.isFinite(item.depth) ? Math.floor(item.depth) : 0;
      const depth = Math.max(0, Math.min(d, stack.length - 1));
      stack.length = depth + 1;
      const parentId = stack[depth];
      let id: string;
      if (item.id !== undefined) {
        const live = inside.get(item.id);
        if (!live || placed.has(item.id)) {
          stack.push(parentId); // skipped: its children attach to its parent
          continue;
        }
        moveNode(doc, item.id, parentId, Number.MAX_SAFE_INTEGER);
        if (item.from !== undefined && item.text && item.text !== live.text && norm(live.text) === norm(item.from)) {
          updateNode(doc, item.id, { text: item.text, note: withOriginal(live.note, live.text) });
        }
        id = item.id;
      } else {
        const text = norm(item.text);
        if (!text) {
          stack.push(parentId);
          continue;
        }
        id = addChild(doc, parentId, text);
      }
      placed.add(id);
      stack.push(id);
    }
    updateNode(doc, branchId, { collapsed: false });
  });
}
