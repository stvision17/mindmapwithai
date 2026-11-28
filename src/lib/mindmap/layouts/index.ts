import { LAYOUT_KINDS, type LayoutKind, type TreeNode } from "../doc";
import { layoutRegion as both } from "./both";
import { layoutRegion as fishbone } from "./fishbone";
import { layoutRegion as flow } from "./flow";
import { layoutRegion as org } from "./org";
import { layoutRegion as radial } from "./radial";
import { layoutRegion as right } from "./right";
import type { RegionBox, Ctx, EdgeSpec, LayoutOpts, Rect, RegionLayout, Side } from "./types";

export type { EdgeSpec, EdgeStyle, LayoutOpts, Rect, Side } from "./types";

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
export function effectiveLayout(node: TreeNode, isRoot: boolean): LayoutKind | null {
  const own = node.layout;
  if (own != null && LAYOUT_KINDS.includes(own) && (isRoot || (own !== "both" && own !== "radial"))) return own;
  return isRoot ? "both" : null;
}

export type KindOf = (node: TreeNode, isRoot: boolean) => LayoutKind | null;
export type MapLayout = { positions: Record<string, Rect>; edges: EdgeSpec[] };

/**
 * Shapes whose reading order must not be reversed. A `right` or `fishbone` box on the left
 * side of `both` (or the left half of `radial`) is mirrored to grow away from the root; a
 * `flow` or `org` box keeps its slot but is always drawn left→right.
 */
const FIXED = new Set<LayoutKind>(["flow", "org"]);

const MIRROR: Record<Side, Side> = { left: "right", right: "left", top: "top", bottom: "bottom" };

function flatten(b: RegionBox, sx: 1 | -1, tx: number, ty: number, out: Record<string, Rect>, edges: EdgeSpec[]) {
  for (const n of b.nodes) out[n.id] = { x: sx === 1 ? tx + n.x : tx - n.x - n.w, y: ty + n.y, w: n.w, h: n.h };
  for (const e of b.edges) edges.push(sx === 1 ? e : { ...e, fromSide: MIRROR[e.fromSide], toSide: MIRROR[e.toSide] });
  for (const s of b.subs) {
    const csx = (sx * s.sx) as 1 | -1;
    const ptx = sx * s.tx + tx;
    // A fixed-orientation box (flow, org) is never mirrored: same slot, drawn unmirrored.
    if (csx === -1 && s.b.fixed) flatten(s.b, 1, ptx - s.b.x0 - s.b.x1, s.ty + ty, out, edges);
    else flatten(s.b, csx, ptx, s.ty + ty, out, edges);
  }
}

/** layoutMap with a custom kind rule (the editor forces the root to `both` until shapes can be chosen). */
export function layoutWith(tree: TreeNode, opts: LayoutOpts, kindOf: KindOf): MapLayout {
  const rootHeight = opts.rootHeight ?? opts.nodeHeight;
  const isOwner = (n: TreeNode) => n !== tree && kindOf(n, false) !== null;
  const region = (owner: TreeNode): RegionBox => {
    const kind = kindOf(owner, owner === tree) ?? "both";
    const box = SHAPES[kind](owner, ctx);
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
  const positions: Record<string, Rect> = {};
  const edges: EdgeSpec[] = [];
  flatten(region(tree), 1, 0, 0, positions, edges);
  // Root box at (0, 0).
  const { x: rx, y: ry } = positions[tree.id];
  if (rx !== 0 || ry !== 0)
    for (const p of Object.values(positions)) {
      p.x -= rx;
      p.y -= ry;
    }
  return { positions, edges };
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
