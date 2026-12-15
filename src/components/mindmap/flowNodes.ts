import { MarkerType, type Edge } from "@xyflow/react";
import type { NodeData } from "@/lib/mindmap/doc";
import { sideMid, type EdgeSpec, type Point, type Rect, type Side, type SpineSpec } from "@/lib/mindmap/layouts";
import type { MindNodeData, RemoteMark } from "./editorContext";
import type { MindFlowNode } from "./MindNode";
import { recentMark, recentTitle } from "@/lib/mindmap/recent";

/**
 * Builds React Flow nodes while keeping every unchanged node object (and its `data`)
 * referentially identical to the previous build. React Flow and `memo(MindNode)` then
 * skip those nodes, so a peer's cursor, a drag move or a press only re-renders the
 * nodes it actually affects — important with hundreds of nodes on a tablet.
 */

export const NO_REMOTE: readonly RemoteMark[] = Object.freeze([]);

export interface NodeInfo {
  node: NodeData;
  parentId: string | null;
  depth: number;
  hue: string;
  descendants: number;
}

export interface BuildInput {
  /** The layout engine's top-left boxes (`layoutMap`). */
  positions: Record<string, Rect>;
  /** The layout engine's edges: each node's incoming edge says which side it attaches to. */
  edges: readonly EdgeSpec[];
  /** The layout engine's `grow`: the side each node's children come out of (default right). */
  grow?: Readonly<Record<string, Side>>;
  index: Map<string, NodeInfo>;
  /** The primary (last clicked) selected node. */
  selectedId: string | null;
  /** Every selected node (multi-select); the primary is always one of them. */
  selectedIds?: ReadonlySet<string>;
  editingId: string | null;
  editable: boolean;
  remoteByNode: Map<string, readonly RemoteMark[]>;
  drag: { subtree: Set<string>; dx: number; dy: number; target: string | null } | null;
  pressingId: string | null;
  /** Unresolved comments per node. */
  commentCounts?: ReadonlyMap<string, number>;
  /** Recent-edit highlight: null = off. `people` maps user id to nickname. */
  recent?: { now: number; people: ReadonlyMap<string, string> } | null;
}

export type NodeCache = Map<string, MindFlowNode>;

const NODE_KEYS: (keyof NodeData)[] = [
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
  "path",
  "file",
  "imageUrl",
  "checked",
  "editedBy",
  "editedKind",
  "editedAt",
  "layout",
];

function sameNodeData(a: NodeData, b: NodeData): boolean {
  if (a === b) return true;
  for (const k of NODE_KEYS) if (a[k] !== b[k]) return false;
  // `flag` is read as a fresh object each time: compare its reason (the 「확인 필요」 fill and tooltip)
  return (a.flag?.reason ?? null) === (b.flag?.reason ?? null);
}

function sameMarks(a: readonly RemoteMark[], b: readonly RemoteMark[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((m, i) => m.clientId === b[i].clientId && m.name === b[i].name && m.color === b[i].color);
}

function sameData(a: MindNodeData, b: MindNodeData): boolean {
  return (
    a.depth === b.depth &&
    a.inSide === b.inSide &&
    a.grow === b.grow &&
    a.hue === b.hue &&
    a.width === b.width &&
    a.height === b.height &&
    a.selected === b.selected &&
    a.primary === b.primary &&
    a.solo === b.solo &&
    a.editing === b.editing &&
    a.editable === b.editable &&
    a.childCount === b.childCount &&
    a.comments === b.comments &&
    a.recent === b.recent &&
    a.recentTip === b.recentTip &&
    a.dropTarget === b.dropTarget &&
    a.dragging === b.dragging &&
    a.pressing === b.pressing &&
    sameMarks(a.remote, b.remote) &&
    sameNodeData(a.n, b.n)
  );
}

export function buildFlowNodes(input: BuildInput, cache: NodeCache): MindFlowNode[] {
  const out: MindFlowNode[] = [];
  const seen = new Set<string>();
  const { drag } = input;
  const inSides = new Map<string, Side>();
  for (const e of input.edges) inSides.set(e.to, e.toSide);
  for (const [id, p] of Object.entries(input.positions)) {
    const info = input.index.get(id);
    if (!info) continue;
    seen.add(id);
    const width = p.w;
    const height = p.h;
    const dragging = !!drag?.subtree.has(id);
    const x = p.x + (dragging ? drag!.dx : 0);
    const y = p.y + (dragging ? drag!.dy : 0);
    const primary = id === input.selectedId;
    const selected = primary || !!input.selectedIds?.has(id);
    const zIndex = dragging ? 20 : primary ? 5 : 0;
    const mark = input.recent ? recentMark(info.node, input.recent.now) : null;
    const data: MindNodeData = {
      n: info.node,
      depth: info.depth,
      inSide: inSides.get(id) ?? null,
      grow: input.grow?.[id] ?? "right",
      hue: info.hue,
      width,
      height,
      selected,
      primary,
      solo: primary && (input.selectedIds?.size ?? 0) <= 1,
      editing: id === input.editingId,
      editable: input.editable,
      childCount: info.descendants,
      remote: (input.remoteByNode.get(id) ?? NO_REMOTE) as RemoteMark[],
      dropTarget: drag?.target === id,
      dragging,
      pressing: id === input.pressingId,
      comments: input.commentCounts?.get(id) ?? 0,
      recent: mark,
      recentTip:
        mark && input.recent
          ? recentTitle(
              info.node.editedBy ? (input.recent.people.get(info.node.editedBy) ?? null) : null,
              input.recent.now - (info.node.editedAt ?? input.recent.now),
            )
          : null,
    };

    const prev = cache.get(id);
    if (prev && prev.position.x === x && prev.position.y === y && prev.zIndex === zIndex && sameData(prev.data, data)) {
      out.push(prev);
      continue;
    }
    const prevData = prev && sameData(prev.data, data) ? prev.data : data;
    const node: MindFlowNode = {
      id,
      type: "mind",
      position: { x, y },
      width,
      height,
      // Known from the layout box: a replaced node object keeps its size (and React Flow its
      // handle bounds) instead of hiding its edges until it is measured again.
      measured: { width, height },
      draggable: false,
      selectable: false,
      connectable: false,
      focusable: false,
      zIndex,
      data: prevData,
    };
    cache.set(id, node);
    out.push(node);
  }
  for (const id of cache.keys()) if (!seen.has(id)) cache.delete(id);
  return out;
}

const HANDLE: Record<Side, string> = { left: "l", right: "r", top: "t", bottom: "b" };

/** Data of a routed edge (`MindEdge`): the engine's route and where its source was laid out. */
export type MindEdgeData = Pick<EdgeSpec, "style" | "fromSide" | "toSide"> & {
  points: Point[];
  /** Layout position of the source handle: the live handle's offset from it moves the route. */
  s0: Point;
};
/** Data of a spine edge (`SpineEdge`). */
export type SpineEdgeData = { points: Point[]; s0: Point; shape: SpineSpec["shape"] };

/**
 * React Flow edges from the layout engine's edges. A plain `curve` keeps React Flow's default
 * bezier (the look every `both` map has always had). Every other edge carries the engine's
 * route points and is drawn by the `mind` edge (elbows rounded, arrows with an arrowhead).
 * Spines (fishbone, flow) come last, as `spine` edges from the owner to its last child.
 * The id stays `e-<target>`: each node has one incoming edge.
 */
export function buildFlowEdges(
  specs: readonly EdgeSpec[],
  index: ReadonlyMap<string, NodeInfo>,
  scale: number,
  dragSubtree: ReadonlySet<string> | null,
  extra: { positions?: Readonly<Record<string, Rect>>; spines?: readonly SpineSpec[] } = {},
): Edge[] {
  const out: Edge[] = [];
  const { positions, spines } = extra;
  for (const s of specs) {
    const info = index.get(s.to);
    if (!info || !index.has(s.from)) continue;
    const edge: Edge = {
      id: `e-${s.to}`,
      source: s.from,
      target: s.to,
      sourceHandle: `${HANDLE[s.fromSide]}-src`,
      targetHandle: `${HANDLE[s.toSide]}-tgt`,
      selectable: false,
      focusable: false,
      interactionWidth: 0,
      style: {
        stroke: info.hue,
        strokeWidth: (info.depth === 1 ? 3 : 2) * scale,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        opacity: dragSubtree?.has(s.to) ? 0.45 : 1,
      },
    };
    const from = positions?.[s.from];
    if (s.points && from) {
      edge.type = "mind";
      edge.data = {
        style: s.style,
        fromSide: s.fromSide,
        toSide: s.toSide,
        points: s.points,
        s0: sideMid(from, s.fromSide),
      } satisfies MindEdgeData;
      if (s.style === "arrow") edge.markerEnd = { type: MarkerType.ArrowClosed, color: info.hue };
    } else if (s.style === "elbow") edge.type = "step";
    else if (s.style === "straight") edge.type = "straight";
    else if (s.style === "arrow") {
      edge.type = "straight";
      edge.markerEnd = { type: MarkerType.ArrowClosed, color: info.hue };
    }
    out.push(edge);
  }
  for (const sp of spines ?? []) {
    const owner = index.get(sp.owner);
    const from = positions?.[sp.owner];
    if (!owner || !from || !index.has(sp.to) || sp.points.length < 2) continue;
    const side: Side = sp.shape === "flow" ? "bottom" : "right";
    out.push({
      id: `spine-${sp.owner}`,
      type: "spine",
      source: sp.owner,
      target: sp.to,
      sourceHandle: `${HANDLE[side]}-src`,
      targetHandle: "l-tgt",
      ariaLabel: "줄기",
      selectable: false,
      focusable: false,
      interactionWidth: 0,
      data: { points: sp.points, s0: sideMid(from, side), shape: sp.shape } satisfies SpineEdgeData,
      style: {
        stroke: owner.hue,
        strokeWidth: (sp.shape === "fishbone" ? 3.5 : 2.5) * scale,
        strokeLinecap: "round",
        opacity: dragSubtree?.has(sp.owner) ? 0.45 : 1,
      },
    });
  }
  return out;
}

export interface SelectionPeer {
  clientId: number;
  name: string;
  color: string;
  selectedNodeId: string | null;
}

/**
 * Remote selection marks per node. Returns `prev` itself when nobody's selection,
 * name or colour changed — so cursor-only awareness updates change nothing downstream.
 */
export function remoteMarks(
  peers: readonly SelectionPeer[],
  prev: Map<string, readonly RemoteMark[]> | null,
): Map<string, readonly RemoteMark[]> {
  const next = new Map<string, RemoteMark[]>();
  for (const p of peers) {
    if (!p.selectedNodeId) continue;
    const list = next.get(p.selectedNodeId) ?? [];
    list.push({ clientId: p.clientId, name: p.name, color: p.color });
    next.set(p.selectedNodeId, list);
  }
  if (prev && prev.size === next.size) {
    let same = true;
    for (const [id, marks] of next) {
      const old = prev.get(id);
      if (!old || !sameMarks(old, marks)) {
        same = false;
        break;
      }
    }
    if (same) return prev;
  }
  return next;
}
