import { hierarchy, tree } from "d3-hierarchy";
import type { TreeNode } from "./doc";

export type LayoutOpts = {
  nodeWidth: (n: TreeNode) => number;
  nodeHeight: number;
  hGap: number;
  vGap: number;
};

export type Position = { x: number; y: number; side: "left" | "right" | "root" };

/**
 * Positions: `x` is the left edge of the node box, `y` its vertical centre.
 * The root sits at (0, 0); level-1 children alternate right, left, right...
 * Each side is laid out independently with d3-hierarchy and then aligned so
 * the root stays at y = 0. Descendants of collapsed nodes are omitted.
 */
export function layoutTree(tree_: TreeNode, opts: LayoutOpts): { positions: Record<string, Position> } {
  const positions: Record<string, Position> = { [tree_.id]: { x: 0, y: 0, side: "root" } };
  if (tree_.collapsed) return { positions };

  const sides: Record<"left" | "right", TreeNode[]> = { right: [], left: [] };
  tree_.children.forEach((c, i) => sides[i % 2 === 0 ? "right" : "left"].push(c));
  const rootWidth = opts.nodeWidth(tree_);

  for (const side of ["right", "left"] as const) {
    if (sides[side].length === 0) continue;
    const virtualRoot: TreeNode = { ...tree_, children: sides[side] };
    const h = hierarchy<TreeNode>(virtualRoot, (n) => (n.collapsed ? [] : n.children));
    const layout = tree<TreeNode>().nodeSize([opts.nodeHeight + opts.vGap, 1]).separation(() => 1);
    layout(h);
    const rootY = h.x ?? 0;
    // One column per depth: width = widest node at that depth on this side.
    const maxW: number[] = [];
    h.each((d) => {
      if (d.depth === 0) return;
      maxW[d.depth] = Math.max(maxW[d.depth] ?? 0, opts.nodeWidth(d.data));
    });
    const offset: number[] = []; // distance from the root edge to the column's near edge
    let acc = opts.hGap;
    for (let d = 1; d < maxW.length; d++) {
      offset[d] = acc;
      acc += maxW[d] + opts.hGap;
    }
    h.each((d) => {
      if (d.depth === 0) return;
      const width = opts.nodeWidth(d.data);
      const x = side === "right" ? rootWidth + offset[d.depth] : -offset[d.depth] - width;
      positions[d.data.id] = { x, y: (d.x ?? 0) - rootY, side };
    });
  }
  return { positions };
}
