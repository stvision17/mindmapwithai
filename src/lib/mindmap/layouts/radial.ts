import type { TreeNode } from "../doc";
import { layoutRegion as layoutRight } from "./right";
import { BlockBuilder, bh, bw, type RegionBox, type Ctx, type Side } from "./types";

/**
 * 방사형 (root only): level-1 subtrees around the root by angle, clockwise from the top.
 * Each subtree is a box (a right tree, mirrored on the left half).
 *
 * The line to a branch runs straight out along its ray, from the root's edge to an entry
 * point half a gap outside the box's near side (left on the right half, right on the left
 * half), level with the branch owner, then across the owner's row into the owner's facing
 * side. Along the ray it stays on the root's side of the box, and the owner's row is clear
 * in every shape, so it never crosses the branch's own nodes.
 *
 * The box sits where its entry point is at distance r along the ray. r is the closed form
 * that keeps the box's circumscribed circle (radius ρ, centre within `off` of the entry
 * point) clear of the root's and inside its own wedge (half-angle π/k), so no two boxes
 * can overlap. O(k).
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
  const wedge = k >= 2 ? Math.sin(Math.PI / k) : 1;
  kids.forEach((c, i) => {
    const cb = ctx.nested(c) ?? layoutRight(c, ctx);
    const a = -Math.PI / 2 + (2 * Math.PI * i) / k;
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    const flip = dx < -1e-9;
    const W = bw(cb);
    const H = bh(cb);
    // Entry point relative to the box's top-left: outside its near side, level with the owner.
    const ex = flip ? W + gap / 2 : -gap / 2;
    const ey = cb.anchor.y - cb.y0 + cb.anchor.h / 2;
    const off = Math.hypot(W / 2 - ex, H / 2 - ey);
    const rho = Math.hypot(W, H) / 2 + gap / 2;
    const r = Math.max(rootR + gap / 2 + rho + off, (rho + off) / wedge);
    const E = { x: r * dx, y: r * dy };
    b.place(cb, E.x - ex, E.y - ey, flip);
    // Where the ray leaves the root's box.
    const t = Math.min(Math.abs(dx) > 1e-9 ? w / 2 / Math.abs(dx) : Infinity, Math.abs(dy) > 1e-9 ? h / 2 / Math.abs(dy) : Infinity);
    let from: Side;
    if (Math.abs(dx) >= Math.abs(dy)) from = dx > 0 ? "right" : "left";
    else from = dy > 0 ? "bottom" : "top";
    b.edge(owner.id, c.id, "straight", from, flip ? "right" : "left", [{ x: t * dx, y: t * dy }, E]);
  });
  return b.build(self);
}
