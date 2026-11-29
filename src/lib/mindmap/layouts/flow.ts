import type { TreeNode } from "../doc";
import { listBlock } from "./list";
import { BlockBuilder, bh, bw, lift, type RegionBox, type Ctx, type Point } from "./types";

/**
 * One level-1 item: its node, then its steps in a left→right row below it.
 *
 * Lines: the first step hangs off a drop a quarter gap in from the item's left edge (left of
 * every step). Arrows run straight along the row between neighbouring steps, except out of a
 * nested right tree or fishbone, whose own children sit right of its owner on that row: that
 * arrow leaves the owner's top, runs along a lane just under the item (above every step box),
 * drops in the gap before the next step and enters it from the left.
 */
function topicBlock(t: TreeNode, ctx: Ctx): RegionBox {
  const b = new BlockBuilder();
  const self = b.node(t.id, 0, 0, ctx.w(t), ctx.h(t), "bottom");
  const { hGap, vGap } = ctx.opts;
  const steps = ctx.kids(t);
  // A step's column is as wide as the step or its item list, whichever is wider.
  const blocks = steps.map((s) => ctx.nested(s) ?? listBlock(s, ctx));
  // Step nodes share one row line (tops aligned), clear of the item node.
  const row = self.h + vGap + Math.max(0, ...blocks.map(lift));
  const lane = self.h + vGap / 2;
  let x = hGap / 2;
  let prev: { id: string; a: { x: number; y: number; w: number; h: number }; wide: boolean } | null = null;
  steps.forEach((s, i) => {
    const sb = blocks[i];
    const left = x;
    const a = b.place(sb, x, row - lift(sb));
    x += bw(sb) + hGap / 2;
    const cy = a.y + a.h / 2;
    if (prev === null) {
      b.edge(t.id, s.id, "elbow", "bottom", "left", [
        { x: hGap / 4, y: self.h },
        { x: hGap / 4, y: cy },
      ]);
    } else if (prev.wide) {
      const p = prev.a;
      const gx = left - hGap / 4;
      const pts: Point[] = [
        { x: p.x + p.w / 2, y: p.y },
        { x: p.x + p.w / 2, y: lane },
        { x: gx, y: lane },
        { x: gx, y: cy },
      ];
      b.edge(prev.id, s.id, "arrow", "top", "left", pts);
    } else {
      b.edge(prev.id, s.id, "arrow", "right", "left", [{ x: prev.a.x + prev.a.w, y: prev.a.y + prev.a.h / 2 }]);
    }
    prev = { id: s.id, a, wide: sb.kind === "right" || sb.kind === "fishbone" };
  });
  return b.build(self);
}

/**
 * 업무 흐름: the owner top-left; level-1 items down a vertical spine; each item's steps in a
 * left→right arrow row; items under a step as a vertical list. The spine drops from the
 * owner a quarter gap in from its left edge; each item hangs off it with a short tick.
 */
export function layoutRegion(owner: TreeNode, ctx: Ctx): RegionBox {
  const b = new BlockBuilder();
  const self = b.node(owner.id, 0, 0, ctx.w(owner), ctx.h(owner), "bottom");
  const { hGap, vGap } = ctx.opts;
  const sx = hGap / 4;
  let y = self.h + vGap * 2;
  let end = self.h;
  let last: string | null = null;
  for (const t of ctx.kids(owner)) {
    const tb = ctx.nested(t) ?? topicBlock(t, ctx);
    const a = b.place(tb, hGap / 2, y);
    y += bh(tb) + vGap * 2;
    end = a.y + a.h / 2;
    b.edge(owner.id, t.id, "elbow", "bottom", "left", [{ x: sx, y: end }]);
    last = t.id;
  }
  if (last) b.spine(owner.id, last, "flow", [{ x: sx, y: self.h }, { x: sx, y: end }]);
  return b.build(self);
}
