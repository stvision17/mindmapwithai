import type { TreeNode } from "../doc";
import { listBlock } from "./list";
import { BlockBuilder, bh, bw, lift, type RegionBox, type Ctx } from "./types";

/**
 * 생선 가시: a horizontal spine runs right from the owner at its mid-height. Children
 * alternate above / below it, left→right in sibling order. Each child's descendants are a
 * list hanging away from the spine (above an upper bone, below a lower one).
 *
 * Each bone leaves the spine a little before its child and slants to the child's side that
 * faces the spine. A nested region whose owner sits on top of its own children (org, flow)
 * always hangs below the spine, so its bone reaches the owner without crossing them.
 */
export function layoutRegion(owner: TreeNode, ctx: Ctx): RegionBox {
  const b = new BlockBuilder();
  const w = ctx.w(owner);
  const self = b.node(owner.id, 0, 0, w, ctx.h(owner), "right");
  const { hGap, vGap } = ctx.opts;
  const spine = self.h / 2;
  const step = hGap / 2;
  const lane = [w + hGap, w + hGap]; // next free x above / below the spine
  let prev = w + hGap - step;
  let end = w;
  let last: string | null = null;
  ctx.kids(owner).forEach((c, i) => {
    const nb = ctx.nested(c);
    // Owner on top of its children (nothing above it, something below): below the spine.
    const up = nb && lift(nb) === 0 && bh(nb) > nb.anchor.h ? false : i % 2 === 0;
    const cb = nb ?? listBlock(c, ctx, up);
    const l = up ? 0 : 1;
    const x = Math.max(lane[l], prev + step);
    const a = b.place(cb, x, up ? spine - vGap - bh(cb) : spine + vGap);
    lane[l] = x + bw(cb) + step;
    prev = x;
    const tx = a.x + a.w / 2;
    const ty = up ? a.y + a.h : a.y;
    // The bone starts on the spine no further back than half a step before the child's box.
    const jx = tx - Math.min(0.6 * Math.abs(ty - spine), a.w / 2 + step / 2);
    b.edge(owner.id, c.id, "straight", "right", up ? "bottom" : "top", [{ x: jx, y: spine }]);
    end = Math.max(end, tx);
    last = c.id;
  });
  if (last) b.spine(owner.id, last, "fishbone", [{ x: w, y: spine }, { x: end, y: spine }]);
  return b.build(self);
}
