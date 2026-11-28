import type { TreeNode } from "../doc";
import { listBlock } from "./list";
import { BlockBuilder, bw, lift, type RegionBox, type Ctx, type Rect } from "./types";

function orgBlock(n: TreeNode, ctx: Ctx, depth: number): RegionBox {
  const kids = ctx.kids(n);
  // Below the owner, a node whose children are all plain leaves lists them downwards.
  if (depth >= 1 && kids.length > 0 && kids.every((c) => !ctx.isOwner(c) && ctx.kids(c).length === 0))
    return listBlock(n, ctx);
  const b = new BlockBuilder();
  const w = ctx.w(n);
  const h = ctx.h(n);
  if (kids.length === 0) return b.build(b.node(n.id, 0, 0, w, h, "bottom"));
  const gap = ctx.opts.hGap / 2;
  const blocks = kids.map((c) => ctx.nested(c) ?? orgBlock(c, ctx, depth + 1));
  // Row of boxes with their owner nodes' tops aligned, all clear of the parent.
  const row = h + gap + Math.max(...blocks.map(lift));
  const anchors: Rect[] = [];
  let x = 0;
  kids.forEach((c, i) => {
    const cb = blocks[i];
    anchors.push(b.place(cb, x, row - lift(cb)));
    x += bw(cb) + gap;
  });
  const first = anchors[0];
  const last = anchors[anchors.length - 1];
  const mid = (first.x + first.w / 2 + last.x + last.w / 2) / 2;
  const self = b.node(n.id, mid - w / 2, 0, w, h, "bottom");
  // Down from the parent, across just below it (above every child box), down into each child.
  const bus = h + gap / 2;
  kids.forEach((c, i) => {
    const cx = anchors[i].x + anchors[i].w / 2;
    b.edge(n.id, c.id, "elbow", "bottom", "top", [
      { x: mid, y: h },
      { x: mid, y: bus },
      { x: cx, y: bus },
    ]);
  });
  return b.build(self);
}

/** 위→아래 조직도: children in a row below, the parent centred above them. */
export function layoutRegion(owner: TreeNode, ctx: Ctx): RegionBox {
  return orgBlock(owner, ctx, 0);
}
