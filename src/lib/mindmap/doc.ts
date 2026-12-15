import * as Y from "yjs";
import { AppError } from "@/server/errors";
import { cleanPath } from "./links";

export type NodeData = {
  id: string;
  parentId: string | null;
  text: string;
  order: number;
  collapsed: boolean;
  color: string | null;
  emoji: string | null;
  icon: string | null;
  note: string;
  link: string | null;
  /** PC or NAS path, copied as text on click (browsers cannot open it). Unset on new nodes, read as null. */
  path: string | null;
  /** A file attached to the node (stored_file in our storage); downloaded through /api/files/{id}. Unset on new nodes. */
  file: NodeFile | null;
  imageUrl: string | null;
  checked: boolean | null;
  /** Last editor (server-written stamp; see src/server/collab/stamps.ts). */
  editedBy: string | null;
  editedKind: EditKind | null;
  /** Server clock, ms epoch. */
  editedAt: number | null;
  /** Map shape for this branch; null = inherit (on the root: "both"). */
  layout: LayoutKind | null;
  /** Meeting map red flag ("확인 필요"); written only by the meeting AI (src/server/meetings/map-delta.ts). */
  flag: { reason: string } | null;
  /** Meeting map: the transcript time this node came from, ms from meeting start. */
  meetingSpan: { startMs: number; endMs: number } | null;
};

export type NodeFile = { id: string; name: string; size: number };
export type EditKind = "human" | "ai";
export type LayoutKind = "both" | "right" | "fishbone" | "org" | "radial" | "flow";
export const LAYOUT_KINDS: readonly LayoutKind[] = ["both", "right", "fishbone", "org", "radial", "flow"];

/** Stamp keys, written only by the server. */
export const STAMP_KEYS = ["editedBy", "editedKind", "editedAt"] as const;
/** Node keys whose change (or the node's creation) gets a new stamp. */
export const STAMPED_KEYS = ["text", "note", "path", "file", "parentId", "order"] as const;
/**
 * Transient node key: set in the same transaction by a client's AI apply; the server stamps
 * the node kind "ai" and deletes the key.
 */
export const AI_MARK = "aiMark";
/**
 * Meeting map node keys, written only by src/server/meetings/map-delta.ts (updateNode ignores
 * them). The stamper deletes `flag` when it stamps a text change (see stamps.ts).
 */
export const FLAG_KEY = "flag";
export const SPAN_KEY = "meetingSpan";
const MEETING_KEYS: readonly string[] = [FLAG_KEY, SPAN_KEY];

export type TreeNode = NodeData & { children: TreeNode[] };

/** Keys a new node is created with. Stamps, layout and the meeting keys are left unset (read as null). */
type CreatedNode = Omit<NodeData, (typeof STAMP_KEYS)[number] | "layout" | "path" | "file" | "flag" | "meetingSpan">;
const NODE_KEYS: (keyof CreatedNode)[] = [
  "id",
  "parentId",
  "text",
  "order",
  "collapsed",
  "color",
  "emoji",
  "icon",
  "note",
  "link",
  "imageUrl",
  "checked",
];

function nodesMap(doc: Y.Doc): Y.Map<Y.Map<unknown>> {
  return doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
}

export function newId(): string {
  const c = globalThis.crypto;
  // randomUUID only exists in secure contexts (https/localhost); getRandomValues always does.
  if (typeof c.randomUUID === "function") return c.randomUUID();
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function getRootId(doc: Y.Doc): string | null {
  return (doc.getMap("meta").get("rootId") as string | undefined) ?? null;
}

function requireRootId(doc: Y.Doc): string {
  const id = getRootId(doc);
  if (!id) throw new AppError("NOT_FOUND", "map has no root");
  return id;
}

function requireNode(doc: Y.Doc, id: string): Y.Map<unknown> {
  const n = nodesMap(doc).get(id);
  if (!n) throw new AppError("NOT_FOUND", `node ${id} not found`);
  return n;
}

function createNodeMap(data: Pick<NodeData, "id" | "parentId" | "text" | "order">): Y.Map<unknown> {
  const m = new Y.Map<unknown>();
  const full: CreatedNode = {
    collapsed: false,
    color: null,
    emoji: null,
    icon: null,
    note: "",
    link: null,
    imageUrl: null,
    checked: null,
    ...data,
  };
  for (const k of NODE_KEYS) m.set(k, full[k]);
  return m;
}

function str(v: unknown, d: string): string {
  return typeof v === "string" ? v : d;
}
function finite(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}
function strOrNull(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

/** Reads a node defensively: peers may write malformed fields. The map key is the id. */
function readNode(key: string, m: Y.Map<unknown>): NodeData {
  const order = m.get("order");
  const checked = m.get("checked");
  const editedKind = m.get("editedKind");
  const editedAt = m.get("editedAt");
  const layout = m.get("layout");
  const flag = m.get(FLAG_KEY) as { reason?: unknown } | null | undefined;
  const span = m.get(SPAN_KEY) as { startMs?: unknown; endMs?: unknown } | null | undefined;
  return {
    id: key,
    parentId: strOrNull(m.get("parentId")),
    text: str(m.get("text"), ""),
    order: typeof order === "number" && Number.isFinite(order) ? order : 0,
    collapsed: m.get("collapsed") === true,
    color: strOrNull(m.get("color")),
    emoji: strOrNull(m.get("emoji")),
    icon: strOrNull(m.get("icon")),
    note: str(m.get("note"), ""),
    link: strOrNull(m.get("link")),
    path: typeof m.get("path") === "string" ? cleanPath(m.get("path") as string) : null,
    file: fileOrNull(m.get("file")),
    imageUrl: strOrNull(m.get("imageUrl")),
    checked: typeof checked === "boolean" ? checked : null,
    editedBy: strOrNull(m.get("editedBy")),
    editedKind: editedKind === "human" || editedKind === "ai" ? editedKind : null,
    editedAt: typeof editedAt === "number" && Number.isFinite(editedAt) ? editedAt : null,
    layout: LAYOUT_KINDS.includes(layout as LayoutKind) ? (layout as LayoutKind) : null,
    flag: flag && typeof flag === "object" && typeof flag.reason === "string" ? { reason: flag.reason } : null,
    meetingSpan:
      span && typeof span === "object" && finite(span.startMs) && finite(span.endMs)
        ? { startMs: span.startMs, endMs: span.endMs }
        : null,
  };
}

const FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function fileOrNull(v: unknown): NodeFile | null {
  if (!v || typeof v !== "object") return null;
  const f = v as { id?: unknown; name?: unknown; size?: unknown };
  if (typeof f.id !== "string" || !FILE_ID.test(f.id) || typeof f.name !== "string" || !f.name) return null;
  if (typeof f.size !== "number" || !Number.isInteger(f.size) || f.size < 0) return null;
  return { id: f.id, name: f.name, size: f.size };
}

function compareNodes(a: NodeData, b: NodeData): number {
  if (a.order !== b.order) return a.order - b.order;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function childrenIndex(doc: Y.Doc): Map<string, NodeData[]> {
  const index = new Map<string, NodeData[]>();
  nodesMap(doc).forEach((m, key) => {
    const n = readNode(key, m);
    if (n.parentId === null) return;
    const list = index.get(n.parentId);
    if (list) list.push(n);
    else index.set(n.parentId, [n]);
  });
  for (const list of index.values()) list.sort(compareNodes);
  return index;
}

function sortedChildren(doc: Y.Doc, parentId: string): NodeData[] {
  return childrenIndex(doc).get(parentId) ?? [];
}

/** Order value placed between two neighbours (either may be absent). */
function orderBetween(prev: number | undefined, next: number | undefined): number {
  if (prev === undefined && next === undefined) return 1;
  if (prev === undefined) return next! - 1;
  if (next === undefined) return prev + 1;
  return (prev + next) / 2;
}

export function initDoc(doc: Y.Doc, rootText: string, opts?: { layout?: LayoutKind }): string {
  const id = newId();
  doc.transact(() => {
    const root = createNodeMap({ id, parentId: null, text: rootText, order: 0 });
    if (opts?.layout) root.set("layout", opts.layout);
    nodesMap(doc).set(id, root);
    doc.getMap("meta").set("rootId", id);
  });
  return id;
}

export function addChild(doc: Y.Doc, parentId: string, text = ""): string {
  requireNode(doc, parentId);
  const id = newId();
  doc.transact(() => {
    const kids = sortedChildren(doc, parentId);
    const order = orderBetween(kids.at(-1)?.order, undefined);
    nodesMap(doc).set(id, createNodeMap({ id, parentId, text, order }));
  });
  return id;
}

/**
 * Adds a child with a caller-chosen order, without scanning the siblings. For bulk inserts
 * that track order themselves (addChild re-indexes the whole map on every call). The parent
 * is not checked: callers validate first.
 */
export function addChildWithOrder(doc: Y.Doc, parentId: string, text: string, order: number): string {
  const id = newId();
  nodesMap(doc).set(id, createNodeMap({ id, parentId, text, order }));
  return id;
}

export function addSibling(doc: Y.Doc, nodeId: string, text = ""): string {
  const node = readNode(nodeId, requireNode(doc, nodeId));
  if (node.parentId === null) throw new AppError("ROOT_NODE", "root has no siblings");
  const parentId = node.parentId;
  const id = newId();
  doc.transact(() => {
    const kids = sortedChildren(doc, parentId);
    const i = kids.findIndex((k) => k.id === nodeId);
    const order = orderBetween(kids[i]?.order ?? node.order, kids[i + 1]?.order);
    nodesMap(doc).set(id, createNodeMap({ id, parentId, text, order }));
  });
  return id;
}

/** Marks a node as written by an AI apply (see AI_MARK). A missing node is ignored. */
export function markAi(doc: Y.Doc, id: string): void {
  nodesMap(doc).get(id)?.set(AI_MARK, true);
}

export function updateNode(
  doc: Y.Doc,
  id: string,
  patch: Partial<Omit<NodeData, "id" | "parentId" | (typeof STAMP_KEYS)[number] | "flag" | "meetingSpan">>,
): void {
  const m = requireNode(doc, id);
  doc.transact(() => {
    for (const [k, v] of Object.entries(patch)) {
      if (k === "id" || k === "parentId" || v === undefined) continue;
      if ((STAMP_KEYS as readonly string[]).includes(k) || MEETING_KEYS.includes(k)) continue;
      m.set(k, v);
    }
  });
}

/**
 * 「확인함」 on a meeting-map 「확인 필요」 node: deletes the `flag` key (never sets it to null). From a person's
 * connection the stamper treats that deletion as a stamped human change, so the node becomes human-owned and the
 * meeting AI never re-flags, rewrites or deletes it again (src/server/collab/stamps.ts). No flag: no write.
 */
export function clearFlag(doc: Y.Doc, id: string): void {
  const m = requireNode(doc, id);
  if (m.has(FLAG_KEY)) m.delete(FLAG_KEY);
}

function collectSubtree(doc: Y.Doc, id: string): string[] {
  const index = childrenIndex(doc);
  const seen = new Set<string>();
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const c of index.get(cur) ?? []) stack.push(c.id);
  }
  return [...seen];
}

export function deleteSubtree(doc: Y.Doc, id: string): void {
  const node = readNode(id, requireNode(doc, id));
  if (node.parentId === null || id === getRootId(doc)) {
    throw new AppError("ROOT_NODE", "cannot delete the root node");
  }
  doc.transact(() => {
    const nodes = nodesMap(doc);
    for (const d of collectSubtree(doc, id)) nodes.delete(d);
  });
}

/**
 * Deletes several nodes (each with its subtree) in one transaction, so one undo step brings
 * them all back. The root and unknown ids are skipped, and an id inside another listed id's
 * subtree is covered by that ancestor. Returns the ids whose subtrees were removed.
 */
export function deleteNodes(doc: Y.Doc, ids: Iterable<string>): string[] {
  const nodes = nodesMap(doc);
  const rootId = getRootId(doc);
  const want = new Set<string>();
  for (const id of ids) if (id !== rootId && nodes.has(id)) want.add(id);
  const parentOf = (id: string): string | null => {
    const m = nodes.get(id);
    return m ? strOrNull(m.get("parentId")) : null;
  };
  const tops = [...want].filter((id) => {
    if (parentOf(id) === null) return false; // a parentless node is a root
    const seen = new Set<string>([id]);
    for (let cur = parentOf(id); cur !== null && !seen.has(cur); cur = parentOf(cur)) {
      if (want.has(cur)) return false;
      seen.add(cur);
    }
    return true;
  });
  if (!tops.length) return [];
  const doomed = new Set<string>();
  for (const t of tops) for (const d of collectSubtree(doc, t)) doomed.add(d);
  doc.transact(() => {
    for (const d of doomed) nodes.delete(d);
  });
  return tops;
}

export function moveNode(doc: Y.Doc, id: string, newParentId: string, index: number): void {
  const node = readNode(id, requireNode(doc, id));
  if (node.parentId === null || id === getRootId(doc)) {
    throw new AppError("ROOT_NODE", "cannot move the root node");
  }
  requireNode(doc, newParentId);
  // Walk up from the new parent; reaching `id` means it is our own descendant.
  const nodes = nodesMap(doc);
  const seen = new Set<string>();
  let cur: string | null = newParentId;
  while (cur !== null && !seen.has(cur)) {
    if (cur === id) throw new AppError("CYCLE", "cannot move a node into its own subtree");
    seen.add(cur);
    const m = nodes.get(cur);
    cur = m ? ((m.get("parentId") as string | null) ?? null) : null;
  }
  doc.transact(() => {
    const siblings = sortedChildren(doc, newParentId).filter((s) => s.id !== id);
    const i = Math.max(0, Math.min(index, siblings.length));
    const order = orderBetween(siblings[i - 1]?.order, siblings[i]?.order);
    const m = requireNode(doc, id);
    m.set("parentId", newParentId);
    m.set("order", order);
  });
}

/**
 * Swaps a node with the sibling `offset` places away in sibling order (−1 = the one above).
 * A step of ±1 writes only the moved node's order unless sibling orders tie.
 * Under a `both` root the children alternate right/left in the layout, so the editor passes ±2
 * there to stay on the same side (±1 everywhere else). Returns false (and writes nothing) when
 * there is no such sibling.
 */
export function reorderSibling(doc: Y.Doc, id: string, offset: number): boolean {
  const node = readNode(id, requireNode(doc, id));
  if (node.parentId === null || offset === 0) return false;
  const kids = sortedChildren(doc, node.parentId);
  const i = kids.findIndex((k) => k.id === id);
  const j = i + offset;
  if (i < 0 || j < 0 || j >= kids.length) return false;
  if (Math.abs(offset) === 1) {
    // One step: place the node between its new neighbours, writing only its own order (so
    // only it gets a new edit stamp). Equal neighbour orders fall through to a renumber.
    const prev = offset > 0 ? kids[j] : kids[j - 1];
    const next = offset > 0 ? kids[j + 1] : kids[j];
    const order = orderBetween(prev?.order, next?.order);
    if ((!prev || order > prev.order) && (!next || order < next.order)) {
      nodesMap(doc).get(id)!.set("order", order);
      return true;
    }
  }
  // A longer stride (±2 keeps a `both` root's children on their side) is a true swap of two nodes.
  doc.transact(() => {
    const nodes = nodesMap(doc);
    let orders = kids.map((k) => k.order);
    // Equal orders (ties broken by id) can't be swapped; renumber the siblings first.
    if (new Set(orders).size !== orders.length) {
      orders = kids.map((_, n) => n + 1);
      kids.forEach((k, n) => nodes.get(k.id)!.set("order", orders[n]));
    }
    nodes.get(kids[i].id)!.set("order", orders[j]);
    nodes.get(kids[j].id)!.set("order", orders[i]);
  });
  return true;
}

/**
 * Outdent: the node (with its subtree) becomes its parent's next sibling.
 * No-op (false) on the root and on the root's direct children.
 */
export function outdentNode(doc: Y.Doc, id: string): boolean {
  const node = readNode(id, requireNode(doc, id));
  if (node.parentId === null) return false;
  const parent = readNode(node.parentId, requireNode(doc, node.parentId));
  if (parent.parentId === null) return false;
  const uncles = sortedChildren(doc, parent.parentId);
  const p = uncles.findIndex((u) => u.id === parent.id);
  moveNode(doc, id, parent.parentId, p + 1);
  return true;
}

/**
 * Builds the tree by walking down from the root. Nodes whose parent vanished,
 * or that sit in a cycle not reachable from the root, are left out; a visited
 * set guarantees termination.
 */
export function getTree(doc: Y.Doc): TreeNode {
  const rootId = requireRootId(doc);
  const rootMap = nodesMap(doc).get(rootId);
  if (!rootMap) throw new AppError("NOT_FOUND", "root node missing");
  const index = childrenIndex(doc);
  const visited = new Set<string>();
  const build = (n: NodeData): TreeNode => {
    visited.add(n.id);
    const children: TreeNode[] = [];
    for (const c of index.get(n.id) ?? []) {
      if (visited.has(c.id)) continue;
      children.push(build(c));
    }
    return { ...n, children };
  };
  return build(readNode(rootId, rootMap));
}
