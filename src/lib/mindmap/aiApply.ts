import * as Y from "yjs";
import { AppError } from "@/server/errors";
import { addChild, deleteSubtree, getTree, markAi, moveNode, updateNode, type TreeNode } from "./doc";
import { findInTree } from "./outline";
import { safeLink } from "./links";

/** One 가지 늘리기 idea; `link` (a web search source) becomes the new node's link. */
export type ExpandIdea = { text: string; link?: string };

/**
 * 가지 늘리기: adds each idea as a child of `parentId`, in order. A link is set only when it
 * is http(s) (checked again here: the result came through the browser). Call inside one
 * transaction. Every new node gets the AI mark (src/lib/mindmap/doc.ts AI_MARK). In all three
 * apply functions only nodes the AI created or whose text/note it wrote are marked; a node
 * that is only moved or re-grouped is not, so the server stamps it human and it stays
 * protected.
 */
export function applyExpand(doc: Y.Doc, parentId: string, ideas: (string | ExpandIdea)[]): string[] {
  const ids: string[] = [];
  doc.transact(() => {
    for (const idea of ideas) {
      const { text, link } = typeof idea === "string" ? { text: idea, link: undefined } : idea;
      const id = addChild(doc, parentId, text);
      const safe = safeLink(link);
      if (safe) updateNode(doc, id, { link: safe });
      markAi(doc, id);
      ids.push(id);
    }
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
          markAi(doc, item.id); // relabelled; a node only re-grouped keeps a human stamp
        }
        id = item.id;
      } else {
        const text = norm(item.text);
        if (!text) {
          stack.push(parentId);
          continue;
        }
        id = addChild(doc, parentId, text);
        markAi(doc, id);
      }
      placed.add(id);
      stack.push(id);
    }
    updateNode(doc, branchId, { collapsed: false });
  });
}

/**
 * One item of a 가지 줄이기 result, in pre-order; depth 0 = a direct child of the branch.
 * `ids` are the existing nodes it stands for (several = a merge; the first live one
 * survives), `from` the texts the AI saw, in the same order.
 */
export type ReduceItem = { depth: number; text: string; ids: string[]; from: string[] };

/** Comments to move after a 가지 줄이기: every comment on a `from` node goes to `to`. */
export type CommentMove = { to: string; from: string[] };

/**
 * The `통합: …` lines a survivor's note gains: its own previous text (`ownText`, when the
 * merge renames it; its note is already there, so not repeated), then every merged-away node
 * with its link, PC path, attached file name and note.
 */
function mergedNote(note: string, ownText: string | null, merged: TreeNode[]): string {
  const lines: string[] = ownText === null ? [] : [`통합: ${norm(ownText) || "(빈 노드)"}`];
  for (const m of merged) {
    lines.push(`통합: ${norm(m.text) || "(빈 노드)"}${m.link ? ` (${m.link})` : ""}`);
    if (m.path) lines.push(`경로: ${m.path}`);
    if (m.file) lines.push(`첨부: ${m.file.name}`);
    if (m.note.trim()) lines.push(m.note.trim());
  }
  if (!lines.length) return note;
  const add = lines.join("\n");
  return note.trim() ? `${note.replace(/\s+$/, "")}\n${add}` : add;
}

/**
 * 가지 줄이기: rebuilds the branch under `branchId` from `items`, merging nodes. Per item the
 * first id whose node still exists inside the branch survives (keeps its id, decorations and
 * comments; gets the item's text); the item's other live nodes are merged into it and deleted
 * once every item is placed. Collaborators may have edited the map since the AI saw it:
 * - an id whose node vanished or left the branch is skipped (never moved or deleted);
 * - an item with no live node is skipped (its children go to its parent);
 * - a merged-away node's remaining children (e.g. ones a collaborator added) move to its
 *   survivor first, so nothing but the merged nodes themselves is deleted;
 * - the survivor's note gains `통합: <text> (<link>)` plus the merged node's note for every
 *   node merged into it (its own previous text first, when the label changes);
 * - a node the AI never saw is not touched otherwise.
 * Returns the comment moves for the nodes actually deleted. Call inside one transaction.
 */
export function applyReduce(doc: Y.Doc, branchId: string, items: ReduceItem[]): CommentMove[] {
  const found = findInTree(getTree(doc), branchId);
  if (!found) throw new AppError("NOT_FOUND", "node not found");

  const inside = new Map<string, TreeNode>(); // live descendants of the branch, as before the apply
  const collect = (n: TreeNode) => {
    for (const c of n.children) {
      inside.set(c.id, c);
      collect(c);
    }
  };
  collect(found.node);

  const survivorOf = new Map<string, string>(); // merged-away id → survivor id
  doc.transact(() => {
    const used = new Set<string>();
    const stack: string[] = [branchId];
    const merges: { survivor: TreeNode; text: string; merged: TreeNode[] }[] = [];
    for (const item of items) {
      const d = Number.isFinite(item.depth) ? Math.floor(item.depth) : 0;
      const depth = Math.max(0, Math.min(d, stack.length - 1));
      stack.length = depth + 1;
      const parentId = stack[depth];
      const live = item.ids.filter((id) => inside.has(id) && !used.has(id));
      if (!live.length) {
        stack.push(parentId); // skipped: its children attach to its parent
        continue;
      }
      for (const id of live) used.add(id);
      const [sid, ...rest] = live;
      moveNode(doc, sid, parentId, Number.MAX_SAFE_INTEGER);
      for (const id of rest) survivorOf.set(id, sid);
      if (rest.length) merges.push({ survivor: inside.get(sid)!, text: norm(item.text), merged: rest.map((id) => inside.get(id)!) });
      stack.push(sid);
    }

    for (const { survivor, text, merged } of merges) {
      const label = text || survivor.text;
      const ownText = label !== survivor.text ? survivor.text : null;
      updateNode(doc, survivor.id, { text: label, note: mergedNote(survivor.note, ownText, merged) });
      // a node holds one attachment: the survivor takes the first merged one; a node whose file has nowhere to go
      // stays (deleting it would let the orphan sweep remove the file)
      let file = survivor.file;
      for (const m of merged) {
        if (!m.file) continue;
        if (!file) {
          file = m.file;
          updateNode(doc, survivor.id, { file });
        } else survivorOf.delete(m.id);
      }
      markAi(doc, survivor.id);
    }

    // Re-read the live tree: placing items moved nodes around. A merged-away node's children
    // that are not themselves merged away go to its survivor before it is deleted.
    const tree = getTree(doc);
    const byId = new Map<string, TreeNode>();
    const index = (n: TreeNode) => {
      byId.set(n.id, n);
      n.children.forEach(index);
    };
    index(tree);
    for (const [gone, sid] of survivorOf) {
      for (const c of byId.get(gone)?.children ?? []) {
        if (!survivorOf.has(c.id)) moveNode(doc, c.id, sid, Number.MAX_SAFE_INTEGER);
      }
    }
    for (const gone of survivorOf.keys()) {
      if (findInTree(getTree(doc), gone)) deleteSubtree(doc, gone);
    }
    updateNode(doc, branchId, { collapsed: false });
  });

  const moves = new Map<string, string[]>();
  for (const [gone, sid] of survivorOf) moves.set(sid, [...(moves.get(sid) ?? []), gone]);
  return [...moves].map(([to, from]) => ({ to, from }));
}

/** One sub-branch of a 긴 글 나누기 result, in pre-order; depth 0 = a direct child of the node. */
export type SplitItem = { depth: number; text: string };

/** A 긴 글 나누기 result: the node's new short `title`, its new children, and the text the AI saw. */
export type SplitResult = { title: string; items: SplitItem[]; from: string };

/**
 * 긴 글 나누기 (AI 정리하기 on long text): adds `items` as new children of `nodeId` in
 * pre-order, after any existing children. The node's text becomes `title` and its old text
 * goes to the note as `원문: …` only if the text is still exactly what the AI saw (`from`); a
 * peer's edit since then is kept, but the children are still added. Marks the new children,
 * and the node only when its text and note were written. A vanished node changes nothing
 * (returns []), so a combined apply never stops half-way. Call inside one transaction.
 */
export function applySplit(doc: Y.Doc, nodeId: string, r: SplitResult): string[] {
  const found = findInTree(getTree(doc), nodeId);
  if (!found) return [];
  const live = found.node;
  const ids: string[] = [];
  doc.transact(() => {
    const stack: string[] = [nodeId];
    for (const item of r.items) {
      const d = Number.isFinite(item.depth) ? Math.floor(item.depth) : 0;
      const depth = Math.max(0, Math.min(d, stack.length - 1));
      stack.length = depth + 1;
      const text = norm(item.text);
      if (!text) {
        stack.push(stack[depth]); // an empty item: its children attach to its parent
        continue;
      }
      const id = addChild(doc, stack[depth], text);
      markAi(doc, id);
      ids.push(id);
      stack.push(id);
    }
    const title = norm(r.title);
    if (title && live.text === r.from) {
      updateNode(doc, nodeId, { text: title, note: withOriginal(live.note, live.text) });
      markAi(doc, nodeId);
    }
    updateNode(doc, nodeId, { collapsed: false });
  });
  return ids;
}
