import type * as Y from "yjs";
import { AppError } from "@/server/errors";
import { addChildWithOrder, deleteSubtree, getTree, moveNode, type NodeData, type TreeNode } from "@/lib/mindmap/doc";
import { parseOutline, type OutlineItem } from "@/lib/mindmap/outline";

/** At most this many branches per add_branches / create_map call. */
export const MAX_BRANCHES = 500;
/** add_branches / create_map refuse to grow a map beyond this many nodes. */
export const MAX_MAP_NODES = 5_000;
/** add_branches / create_map refuse nodes deeper than this (root = 0): the layout recurses. */
export const MAX_DEPTH = 200;
export const MAX_TEXT = 2_000;
export const MAX_NOTE = 20_000;
const MAX_OUTLINE_CHARS = 1_000_000;

export type SnapshotNode = { text: string; note: string; parentId: string | null; order: number };
/** What `map_changes` compares: every node reachable from the root, keyed by id. */
export type Snapshot = Record<string, SnapshotNode>;
export type FlatNode = NodeData & { depth: number };
export type SnapshotDiff = { added: string[]; updated: string[]; moved: string[]; deleted: string[] };

const notFound = (id: string) => new AppError("NOT_FOUND", `가지를 찾을 수 없어요 (id: ${id}). read_map으로 최신 id를 확인하세요`);
const rootRefused = (what: string) => new AppError("ROOT_NODE", `제목(가운데 가지)은 ${what} 수 없어요`);

/** Every node reachable from the root, in pre-order, with its depth (root = 0). */
export function flattenTree(doc: Y.Doc): FlatNode[] {
  const out: FlatNode[] = [];
  const walk = (n: TreeNode, depth: number) => {
    const { children, ...data } = n;
    out.push({ ...data, depth });
    for (const c of children) walk(c, depth + 1);
  };
  walk(getTree(doc), 0);
  return out;
}

export function snapshotFromFlat(nodes: FlatNode[]): Snapshot {
  const snap: Snapshot = {};
  for (const n of nodes) snap[n.id] = { text: n.text, note: n.note, parentId: n.parentId, order: n.order };
  return snap;
}

export function snapshotOf(doc: Y.Doc): Snapshot {
  return snapshotFromFlat(flattenTree(doc));
}

/**
 * Compares two snapshots. `updated` = text or note changed; `moved` = parent or order changed
 * (a moved subtree reports only its top node, since its descendants keep their parent);
 * `deleted` = only the top node of each removed subtree. A node can be both updated and moved.
 */
export function diffSnapshots(prev: Snapshot, next: Snapshot): SnapshotDiff {
  const has = (s: Snapshot, id: string | null) => id !== null && Object.prototype.hasOwnProperty.call(s, id);
  const diff: SnapshotDiff = { added: [], updated: [], moved: [], deleted: [] };
  for (const id of Object.keys(next)) {
    const n = next[id];
    if (!has(prev, id)) {
      diff.added.push(id);
      continue;
    }
    const p = prev[id];
    if (p.text !== n.text || p.note !== n.note) diff.updated.push(id);
    if (p.parentId !== n.parentId || p.order !== n.order) diff.moved.push(id);
  }
  for (const id of Object.keys(prev)) {
    if (has(next, id)) continue;
    const parent = prev[id].parentId;
    // inside another deleted node's subtree → covered by that top
    if (has(prev, parent) && !has(next, parent)) continue;
    diff.deleted.push(id);
  }
  return diff;
}

/** Reads a stored snapshot defensively (the jsonb column is untyped). */
export function readSnapshot(value: unknown): Snapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out: Snapshot = {};
  for (const [id, v] of Object.entries(value as Record<string, unknown>)) {
    if (!v || typeof v !== "object") continue;
    const o = v as Record<string, unknown>;
    out[id] = {
      text: typeof o.text === "string" ? o.text : "",
      note: typeof o.note === "string" ? o.note : "",
      parentId: typeof o.parentId === "string" ? o.parentId : null,
      order: typeof o.order === "number" ? o.order : 0,
    };
  }
  return out;
}

export function validText(text: unknown, what = "가지 글"): string {
  if (typeof text !== "string") throw new AppError("VALIDATION", `${what}은 문자열이어야 해요`);
  if (text.length > MAX_TEXT) throw new AppError("VALIDATION", `${what}은 ${MAX_TEXT}자 이하로 써 주세요`);
  return text;
}

function validNote(note: unknown): string {
  if (typeof note !== "string") throw new AppError("VALIDATION", "메모는 문자열이어야 해요");
  if (note.length > MAX_NOTE) throw new AppError("VALIDATION", `메모는 ${MAX_NOTE}자 이하로 써 주세요`);
  return note;
}

/**
 * Parses a `- text` bullet outline (two spaces per level) into branches to add. The shallowest
 * line becomes depth 0 and a jump of more than one level is clamped to one.
 */
export function parseBranchOutline(outline: unknown): OutlineItem[] {
  if (typeof outline !== "string" || !outline.trim()) {
    throw new AppError("VALIDATION", "개요가 비어 있어요. `- 가지` 형식으로 한 줄에 하나씩 써 주세요");
  }
  if (outline.length > MAX_OUTLINE_CHARS) throw new AppError("TOO_LARGE", "개요가 너무 길어요");
  const lines = outline.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length > MAX_BRANCHES) {
    throw new AppError("LIMIT", `한 번에 추가할 수 있는 가지는 최대 ${MAX_BRANCHES}개예요 (지금 ${lines.length}개)`);
  }
  let raw: OutlineItem[];
  try {
    raw = parseOutline(outline);
  } catch {
    const bad = lines.find((l) => !/^ *-(?: .*)?$/.test(l.trimEnd()));
    throw new AppError(
      "VALIDATION",
      `개요 형식이 잘못됐어요${bad ? ` ("${bad.trim().slice(0, 40)}")` : ""}. 각 줄은 "- 글"로 쓰고, 한 단계마다 공백 두 칸으로 들여 써 주세요`,
    );
  }
  const base = Math.min(...raw.map((i) => i.depth));
  const items: OutlineItem[] = [];
  let prevDepth = -1;
  for (const r of raw) {
    const depth = Math.min(r.depth - base, prevDepth + 1);
    items.push({ depth, text: validText(r.text) });
    prevDepth = depth;
  }
  return items;
}

/** Reachable node ids → their data (orphans and unreachable cycles are not addressable). */
function reachable(doc: Y.Doc): Map<string, FlatNode> {
  return new Map(flattenTree(doc).map((n) => [n.id, n]));
}

function requireReachable(nodes: Map<string, FlatNode>, id: unknown): FlatNode {
  const n = typeof id === "string" ? nodes.get(id) : undefined;
  if (!n) throw notFound(String(id));
  return n;
}

/**
 * Adds the parsed outline under `parentId`, appended after its current children. Validates
 * before writing. Returns the created nodes in outline order.
 */
export function addOutline(doc: Y.Doc, parentId: string, items: OutlineItem[]): { id: string; text: string; parentId: string }[] {
  const nodes = reachable(doc);
  const parent = requireReachable(nodes, parentId);
  if (items.length > MAX_BRANCHES) {
    throw new AppError("LIMIT", `한 번에 추가할 수 있는 가지는 최대 ${MAX_BRANCHES}개예요`);
  }
  const total = doc.getMap("nodes").size; // every stored node, reachable or not
  if (total + items.length > MAX_MAP_NODES) {
    throw new AppError(
      "LIMIT",
      `맵 하나의 가지는 최대 ${MAX_MAP_NODES}개예요 (지금 ${total}개, 추가하려는 것 ${items.length}개). 맵을 나누거나 가지를 줄여 주세요`,
    );
  }
  // addOutline places a depth-d item at parent depth + 1 + d
  const deepest = parent.depth + 1 + Math.max(0, ...items.map((i) => i.depth));
  if (items.length && deepest > MAX_DEPTH) {
    throw new AppError("LIMIT", `가지는 가운데에서 최대 ${MAX_DEPTH}단계까지만 깊어질 수 있어요 (이 요청은 ${deepest}단계). 다른 가지 아래에 나눠 추가해 주세요`);
  }
  const created: { id: string; text: string; parentId: string }[] = [];
  // Orders are tracked here (one sibling scan, not one per new node): appended after the
  // parent's current last child, new nodes' children numbered 1, 2, …
  let last = -Infinity;
  for (const n of nodes.values()) if (n.parentId === parentId && n.order > last) last = n.order;
  const nextOrder = new Map<string, number>([[parentId, last === -Infinity ? 1 : last + 1]]);
  doc.transact(() => {
    const stack: string[] = [parentId]; // stack[d] = latest node at outline depth d - 1
    for (const item of items) {
      const depth = Math.min(item.depth + 1, stack.length);
      stack.length = depth;
      const parent = stack[depth - 1];
      const order = nextOrder.get(parent) ?? 1;
      nextOrder.set(parent, order + 1);
      const id = addChildWithOrder(doc, parent, item.text, order);
      stack[depth] = id;
      created.push({ id, text: item.text, parentId: parent });
    }
  });
  return created;
}

/**
 * Writes text and/or note. With `expectedText`, refuses (before writing) when the node's
 * current text differs, so a person's edit made after Claude read the map is not overwritten.
 */
export function applyUpdate(
  doc: Y.Doc,
  id: string,
  patch: { text?: unknown; note?: unknown; expectedText?: unknown },
): void {
  const text = patch.text === undefined ? undefined : validText(patch.text);
  const note = patch.note === undefined ? undefined : validNote(patch.note);
  if (text === undefined && note === undefined) throw new AppError("VALIDATION", "바꿀 text나 note를 주세요");
  const node = requireReachable(reachable(doc), id);
  if (patch.expectedText !== undefined && node.text !== patch.expectedText) {
    const now = node.text.length > 60 ? `${node.text.slice(0, 60)}…` : node.text;
    throw new AppError(
      "CONFLICT",
      `그 사이에 가지 글이 바뀌었어요 (지금: "${now}"). 덮어쓰지 않았어요. read_map으로 다시 읽고 고쳐 주세요`,
    );
  }
  const m = (doc.getMap("nodes") as Y.Map<Y.Map<unknown>>).get(id)!;
  doc.transact(() => {
    if (text !== undefined && m.get("text") !== text) m.set("text", text);
    if (note !== undefined && m.get("note") !== note) m.set("note", note);
  });
}

export function applyMove(doc: Y.Doc, id: string, newParentId: string, index?: number): void {
  const nodes = reachable(doc);
  const node = requireReachable(nodes, id);
  if (node.parentId === null) throw rootRefused("옮길");
  requireReachable(nodes, newParentId);
  for (let cur: string | null = newParentId; cur !== null; cur = nodes.get(cur)?.parentId ?? null) {
    if (cur === id) throw new AppError("CYCLE", "가지를 자기 하위 가지 아래로 옮길 수 없어요");
  }
  const siblings = [...nodes.values()].filter((n) => n.parentId === newParentId && n.id !== id).length;
  const i = index === undefined ? siblings : Math.max(0, Math.min(Math.trunc(index), siblings));
  moveNode(doc, id, newParentId, i);
}

export function checkDeletable(doc: Y.Doc, id: string): void {
  const node = requireReachable(reachable(doc), id);
  if (node.parentId === null) throw rootRefused("지울");
}

export function applyDelete(doc: Y.Doc, id: string): void {
  checkDeletable(doc, id);
  deleteSubtree(doc, id);
}
