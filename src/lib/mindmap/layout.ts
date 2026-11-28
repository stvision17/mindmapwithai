import type { TreeNode } from "./doc";
import { layoutWith } from "./layouts";

export type LayoutOpts = {
  nodeWidth: (n: TreeNode) => number;
  nodeHeight: number;
  hGap: number;
  vGap: number;
};

export type Position = { x: number; y: number; side: "left" | "right" | "root" };

/**
 * Old editor API, kept until Task 7 moves the editor to `layoutMap` (./layouts).
 * A thin wrapper over the new engine's `both` shape, forced for the whole map: node `layout`
 * values are ignored here, because the editor still draws its edges from `side`.
 * Positions: `x` is the left edge of the node box, `y` its vertical centre. The root sits
 * at (0, 0); level-1 children alternate right, left, right... Descendants of collapsed nodes
 * are omitted.
 */
export function layoutTree(tree_: TreeNode, opts: LayoutOpts): { positions: Record<string, Position> } {
  const { positions: boxes } = layoutWith(tree_, opts, (_n, isRoot) => (isRoot ? "both" : null));
  const half = opts.nodeHeight / 2; // the root has nodeHeight here too
  const positions: Record<string, Position> = { [tree_.id]: { x: 0, y: 0, side: "root" } };
  const visit = (n: TreeNode, side: "left" | "right") => {
    const b = boxes[n.id];
    if (!b) return;
    positions[n.id] = { x: b.x, y: b.y + b.h / 2 - half, side };
    if (!n.collapsed) for (const c of n.children) visit(c, side);
  };
  if (!tree_.collapsed) tree_.children.forEach((c, i) => visit(c, i % 2 === 0 ? "right" : "left"));
  return { positions };
}
