import type { TreeNode } from "../doc";
import { layoutRegion as layoutRight } from "./right";
import { BlockBuilder, bh, bw, sideMid, type RegionBox, type Ctx, type Side } from "./types";

/**
 * 방사형 (root only): level-1 subtrees around the root by angle, clockwise from the top.
 * Each subtree is a box (a right tree, mirrored on the left half). Box i is pushed out along
 * its ray until its circumscribed circle clears the root's and fits in its own wedge
 * (half-angle π/k), so no two boxes can overlap. Closed form, O(k).
 */
export function layoutRegion(owner: TreeNode, ctx: Ctx): RegionBox {
  const b = new BlockBuilder();
  const w = ctx.w(owner);
  const h = ctx.h(owner);
  const self = b.node(owner.id, -w / 2, -h / 2, w, h, "right");
  const kids = ctx.kids(owner);
  const k = kids.length;
  const gap = ctx.opts.vGap;
  const rootR = Math.hypot(w, h) / 2;
  const wedge = k >= 3 ? Math.sin(Math.PI / k) : 1;
  kids.forEach((c, i) => {
    const cb = ctx.nested(c) ?? layoutRight(c, ctx);
    const a = -Math.PI / 2 + (2 * Math.PI * i) / k;
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    const rho = Math.hypot(bw(cb), bh(cb)) / 2 + gap / 2;
    const r = Math.max(rootR + gap / 2 + rho, rho / wedge);
    b.place(cb, r * dx - bw(cb) / 2, r * dy - bh(cb) / 2, dx < -1e-9);
    let from: Side, to: Side;
    if (Math.abs(dx) >= Math.abs(dy)) [from, to] = dx > 0 ? ["right", "left"] : ["left", "right"];
    else [from, to] = dy > 0 ? ["bottom", "top"] : ["top", "bottom"];
    b.edge(owner.id, c.id, "straight", from, to, [sideMid(self, from)]);
  });
  return b.build(self);
}
