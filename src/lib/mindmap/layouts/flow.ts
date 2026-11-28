import type { TreeNode } from "../doc";
import { listBlock } from "./list";
import { BlockBuilder, bh, bw, lift, type RegionBox, type Ctx } from "./types";

/** One level-1 item: its node, then its steps in a left→right row below it. */
function topicBlock(t: TreeNode, ctx: Ctx): RegionBox {
  const b = new BlockBuilder();
  const self = b.node(t.id, 0, 0, ctx.w(t), ctx.h(t));
  const { hGap, vGap } = ctx.opts;
  const steps = ctx.kids(t);
  // A step's column is as wide as the step or its item list, whichever is wider.
  const blocks = steps.map((s) => ctx.nested(s) ?? listBlock(s, ctx));
  // Step nodes share one row line (tops aligned), clear of the item node.
  const row = self.h + vGap + Math.max(0, ...blocks.map(lift));
  let x = hGap / 2;
  let prev: string | null = null;
  steps.forEach((s, i) => {
    const sb = blocks[i];
    b.place(sb, x, row - lift(sb));
    x += bw(sb) + hGap / 2;
    if (prev === null) b.edge(t.id, s.id, "elbow", "bottom", "left");
    else b.edge(prev, s.id, "arrow", "right", "left");
    prev = s.id;
  });
  return b.build(self);
}

/**
 * 업무 흐름: the owner top-left; level-1 items down a vertical spine; each item's steps in a
 * left→right arrow row; items under a step as a vertical list.
 */
export function layoutRegion(owner: TreeNode, ctx: Ctx): RegionBox {
  const b = new BlockBuilder();
  const self = b.node(owner.id, 0, 0, ctx.w(owner), ctx.h(owner));
  const { hGap, vGap } = ctx.opts;
  let y = self.h + vGap * 2;
  for (const t of ctx.kids(owner)) {
    const tb = ctx.nested(t) ?? topicBlock(t, ctx);
    b.place(tb, hGap / 2, y);
    y += bh(tb) + vGap * 2;
    b.edge(owner.id, t.id, "elbow", "bottom", "left");
  }
  return b.build(self);
}
