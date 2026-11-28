import type { TreeNode } from "../doc";
import { oneSide } from "./both";
import { BlockBuilder, type Block, type Ctx } from "./types";

/** 오른쪽 트리: children stacked vertically to the right, one column per level. */
export function layoutRight(owner: TreeNode, ctx: Ctx): Block {
  const b = new BlockBuilder();
  const h = ctx.h(owner);
  const self = b.node(owner.id, 0, -h / 2, ctx.w(owner), h);
  oneSide(b, owner, ctx.kids(owner), "right", ctx, "elbow");
  return b.build(self);
}
