import type { TreeNode } from "../doc";
import { oneSide } from "./both";
import { BlockBuilder, type RegionBox, type Ctx } from "./types";

/** 오른쪽 트리: children stacked vertically to the right, one column per level. */
export function layoutRegion(owner: TreeNode, ctx: Ctx): RegionBox {
  const b = new BlockBuilder();
  const h = ctx.h(owner);
  const self = b.node(owner.id, 0, -h / 2, ctx.w(owner), h, "right");
  oneSide(b, self, owner, ctx.kids(owner), "right", ctx, "elbow");
  return b.build(self);
}
