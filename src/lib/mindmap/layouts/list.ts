import type { TreeNode } from "../doc";
import { BlockBuilder, bh, type RegionBox, type Ctx } from "./types";

/**
 * Shared helper: an indented vertical list. The node, then its region descendants listed
 * below it (above it when `up`), each level indented by hGap/2. Used for flow items,
 * fishbone bones and org leaf lists.
 */
export function listBlock(n: TreeNode, ctx: Ctx, up = false): RegionBox {
  const b = new BlockBuilder();
  const self = b.node(n.id, 0, 0, ctx.w(n), ctx.h(n));
  const kids = ctx.kids(n);
  if (kids.length === 0) return b.build(self);
  const { vGap, hGap } = ctx.opts;
  const blocks = kids.map((c) => ctx.nested(c) ?? listBlock(c, ctx, up));
  let y = self.h + vGap;
  if (up) {
    let total = -vGap;
    for (const cb of blocks) total += bh(cb) + vGap;
    y = -vGap - total;
  }
  kids.forEach((c, i) => {
    b.place(blocks[i], hGap / 2, y);
    y += bh(blocks[i]) + vGap;
    b.edge(n.id, c.id, "elbow", up ? "top" : "bottom", "left");
  });
  return b.build(self);
}
