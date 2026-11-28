import type { TreeNode } from "../doc";
import { listBlock } from "./list";
import { BlockBuilder, bh, bw, type RegionBox, type Ctx } from "./types";

/**
 * 생선 가시: a horizontal spine runs right from the owner at its mid-height. Children
 * alternate above / below it, left→right in sibling order. Each child's descendants are a
 * list hanging away from the spine (above an upper bone, below a lower one).
 */
export function layoutRegion(owner: TreeNode, ctx: Ctx): RegionBox {
  const b = new BlockBuilder();
  const w = ctx.w(owner);
  const self = b.node(owner.id, 0, 0, w, ctx.h(owner));
  const { hGap, vGap } = ctx.opts;
  const spine = self.h / 2;
  const step = hGap / 2;
  const lane = [w + hGap, w + hGap]; // next free x above / below the spine
  let prev = w + hGap - step;
  ctx.kids(owner).forEach((c, i) => {
    const up = i % 2 === 0;
    const cb = ctx.nested(c) ?? listBlock(c, ctx, up);
    const l = up ? 0 : 1;
    const x = Math.max(lane[l], prev + step);
    b.place(cb, x, up ? spine - vGap - bh(cb) : spine + vGap);
    lane[l] = x + bw(cb) + step;
    prev = x;
    b.edge(owner.id, c.id, "straight", "right", up ? "bottom" : "top");
  });
  return b.build(self);
}
