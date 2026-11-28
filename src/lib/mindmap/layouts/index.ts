import { LAYOUT_KINDS, type LayoutKind, type TreeNode } from "../doc";
import { layoutRegion as both } from "./both";
import { layoutRegion as fishbone } from "./fishbone";
import { layoutRegion as flow } from "./flow";
import { layoutRegion as org } from "./org";
import { layoutRegion as radial } from "./radial";
import { layoutRegion as right } from "./right";
import type { RegionBox, Ctx, EdgeSpec, LayoutOpts, Point, Rect, RegionLayout, Side, SpineSpec } from "./types";

export type { EdgeSpec, EdgeStyle, LayoutOpts, Point, Rect, Side, SpineSpec } from "./types";
export { pathD, routeOf, spineD } from "./route";
export { sideMid } from "./types";

const SHAPES: Record<LayoutKind, RegionLayout> = {
  both,
  right,
  fishbone,
  org,
  radial,
  flow,
};

/**
 * The node's own layout if valid for its position (`both`/`radial` only on the root), else
 * null (inherit). The root never inherits: null or invalid there counts as `both`.
 */
export function effectiveLayout(node: { layout: LayoutKind | null }, isRoot: boolean): LayoutKind | null {
  const own = node.layout;
  if (own != null && LAYOUT_KINDS.includes(own) && (isRoot || (own !== "both" && own !== "radial"))) return own;
  return isRoot ? "both" : null;
}

/**
 * The shape a node is drawn in, for the 디자인 적용 방식 menu: its own layout, else the nearest
 * ancestor's. `chain` is the node, its parent, ... up to the root. Below a `both` or
 * `radial` root a branch is drawn as a right tree (mirrored where the map grows left).
 */
export function shownLayout(chain: readonly { layout: LayoutKind | null }[]): LayoutKind {
  for (let i = 0; i < chain.length; i++) {
    const isRoot = i === chain.length - 1;
    const k = effectiveLayout(chain[i], isRoot);
    if (k === null) continue;
    if (i === 0 && isRoot) return k;
    return k === "both" || k === "radial" ? "right" : k;
  }
  return "both";
}

export type KindOf = (node: TreeNode, isRoot: boolean) => LayoutKind | null;
export type MapLayout = {
  positions: Record<string, Rect>;
  edges: EdgeSpec[];
  /** Fishbone and flow backbones. */
  spines: SpineSpec[];
  /** Per node: the side its children come out of. */
  grow: Record<string, Side>;
};

/**
 * Shapes whose reading order must not be reversed. A `right` or `fishbone` box on the left
 * side of `both` (or the left half of `radial`) is mirrored to grow away from the root; a
 * `flow` or `org` box keeps its slot but is always drawn left→right.
 */
const FIXED = new Set<LayoutKind>(["flow", "org"]);

const MIRROR: Record<Side, Side> = { left: "right", right: "left", top: "top", bottom: "bottom" };

type Out = { positions: Record<string, Rect>; edges: EdgeSpec[]; spines: SpineSpec[]; grow: Record<string, Side> };

function flatten(b: RegionBox, sx: 1 | -1, tx: number, ty: number, kind: LayoutKind, out: Out) {
  const shape = b.kind ?? kind;
  const pt = (p: Point): Point => ({ x: sx === 1 ? tx + p.x : tx - p.x, y: ty + p.y });
  for (const n of b.nodes) {
    out.positions[n.id] = { x: sx === 1 ? tx + n.x : tx - n.x - n.w, y: ty + n.y, w: n.w, h: n.h };
    out.grow[n.id] = sx === 1 ? n.grow : MIRROR[n.grow];
  }
  for (const e of b.edges) {
    const f: EdgeSpec = { ...e, shape };
    if (sx === -1) {
      f.fromSide = MIRROR[e.fromSide];
      f.toSide = MIRROR[e.toSide];
    }
    if (e.points) f.points = e.points.map(pt);
    out.edges.push(f);
  }
  for (const s of b.spines) out.spines.push({ ...s, points: s.points.map(pt) });
  for (const s of b.subs) {
    const csx = (sx * s.sx) as 1 | -1;
    const ptx = sx * s.tx + tx;
    // A fixed-orientation box (flow, org) is never mirrored: same slot, drawn unmirrored.
    if (csx === -1 && s.b.fixed) flatten(s.b, 1, ptx - s.b.x0 - s.b.x1, s.ty + ty, shape, out);
    else flatten(s.b, csx, ptx, s.ty + ty, shape, out);
  }
}

/** layoutMap with a custom kind rule (the editor forces the root to `both` until shapes can be chosen). */
export function layoutWith(tree: TreeNode, opts: LayoutOpts, kindOf: KindOf): MapLayout {
  const rootHeight = opts.rootHeight ?? opts.nodeHeight;
  const isOwner = (n: TreeNode) => n !== tree && kindOf(n, false) !== null;
  const region = (owner: TreeNode): RegionBox => {
    const kind = kindOf(owner, owner === tree) ?? "both";
    const box = SHAPES[kind](owner, ctx);
    box.kind = kind;
    if (FIXED.has(kind)) box.fixed = true;
    return box;
  };
  const ctx: Ctx = {
    opts,
    w: opts.nodeWidth,
    h: (n) => (n === tree ? rootHeight : opts.nodeHeight),
    kids: (n) => (n.collapsed ? [] : n.children),
    isOwner,
    nested: (n) => (isOwner(n) ? region(n) : null),
  };
  const out: Out = { positions: {}, edges: [], spines: [], grow: {} };
  const top = region(tree);
  flatten(top, 1, 0, 0, top.kind!, out);
  // Root box at (0, 0).
  const { x: rx, y: ry } = out.positions[tree.id];
  if (rx !== 0 || ry !== 0) {
    const shift = (p: Point) => {
      p.x -= rx;
      p.y -= ry;
    };
    for (const p of Object.values(out.positions)) shift(p);
    for (const e of out.edges) e.points?.forEach(shift);
    for (const s of out.spines) s.points.forEach(shift);
  }
  return out;
}

/**
 * Lays out the whole map. A region is an owner (the root, or a node with its own valid
 * layout) plus its descendants down to, not including, the next owner. The owner's kind
 * lays out the whole region; each nested region is laid out first and placed as an opaque
 * box. Positions are top-left boxes with the root box at (0, 0). Collapsed nodes have no
 * visible children.
 */
export function layoutMap(tree: TreeNode, opts: LayoutOpts): MapLayout {
  return layoutWith(tree, opts, effectiveLayout);
}
