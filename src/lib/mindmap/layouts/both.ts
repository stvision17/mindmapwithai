import { hierarchy, tree } from "d3-hierarchy";
import type { TreeNode } from "../doc";
import { BlockBuilder, bh, bw, type RegionBox, type Ctx, type EdgeStyle } from "./types";

/**
 * One side of a d3 tidy tree from `owner`, whose box is at x ∈ [0, ownerW], centred on y = 0.
 * This is the old layoutTree arithmetic. A nested region is a d3 leaf: its box takes the
 * node's column (widening it) and its height goes into the separation. The separation is
 * exactly 1 unit for two plain nodes, so plain trees come out identical to the old layout.
 */
export function oneSide(
  b: BlockBuilder,
  owner: TreeNode,
  list: TreeNode[],
  side: "left" | "right",
  ctx: Ctx,
  style: EdgeStyle,
): void {
  if (list.length === 0) return;
  const { nodeHeight, hGap, vGap } = ctx.opts;
  const nested = new Map<TreeNode, RegionBox>();
  const virtualRoot: TreeNode = { ...owner, children: list };
  const h = hierarchy<TreeNode>(virtualRoot, (n) => {
    if (n === virtualRoot) return n.children;
    const nb = ctx.nested(n);
    if (nb) {
      nested.set(n, nb);
      return [];
    }
    return ctx.kids(n);
  });
  const unit = nodeHeight + vGap;
  const ext = (n: TreeNode) => {
    const nb = nested.get(n);
    return nb ? bh(nb) : nodeHeight;
  };
  const width = (n: TreeNode) => {
    const nb = nested.get(n);
    return nb ? bw(nb) : ctx.w(n);
  };
  // d3 applies `separation` to each adjacent pair at the same depth (siblings and contour
  // neighbours), so centre distance ≥ (ha + hb) / 2 + vGap for every such pair.
  tree<TreeNode>()
    .nodeSize([unit, 1])
    .separation((p, q) => ((ext(p.data) + ext(q.data)) / 2 + vGap) / unit)(h);
  const rootY = h.x ?? 0;
  const ownerW = ctx.w(owner);
  // One column per depth: width = widest box at that depth on this side.
  const maxW: number[] = [];
  h.each((d) => {
    if (d.depth === 0) return;
    maxW[d.depth] = Math.max(maxW[d.depth] ?? 0, width(d.data));
  });
  const offset: number[] = []; // distance from the owner's edge to the column's near edge
  let acc = hGap;
  for (let d = 1; d < maxW.length; d++) {
    offset[d] = acc;
    acc += maxW[d] + hGap;
  }
  const right = side === "right";
  h.each((d) => {
    if (d.depth === 0) return;
    const n = d.data;
    const wd = width(n);
    const x = right ? ownerW + offset[d.depth] : -offset[d.depth] - wd;
    const cy = (d.x ?? 0) - rootY;
    const nb = nested.get(n);
    // A nested box on the left side is mirrored so it grows away from the root.
    if (nb) b.place(nb, x, cy - bh(nb) / 2, !right);
    else b.node(n.id, x, cy - nodeHeight / 2, wd, nodeHeight);
    b.edge(d.parent!.data.id, n.id, style, right ? "right" : "left", right ? "left" : "right");
  });
}

/** 양쪽 펼침 (root only): level-1 children alternate right, left, right... */
export function layoutRegion(owner: TreeNode, ctx: Ctx): RegionBox {
  const b = new BlockBuilder();
  const h = ctx.h(owner);
  const self = b.node(owner.id, 0, -h / 2, ctx.w(owner), h);
  const sides: Record<"left" | "right", TreeNode[]> = { right: [], left: [] };
  ctx.kids(owner).forEach((c, i) => sides[i % 2 === 0 ? "right" : "left"].push(c));
  oneSide(b, owner, sides.right, "right", ctx, "curve");
  oneSide(b, owner, sides.left, "left", ctx, "curve");
  return b.build(self);
}
