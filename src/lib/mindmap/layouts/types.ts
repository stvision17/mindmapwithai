import type { TreeNode } from "../doc";

export type Side = "left" | "right" | "top" | "bottom";
export type EdgeStyle = "curve" | "elbow" | "straight" | "arrow";
export type EdgeSpec = { from: string; to: string; style: EdgeStyle; fromSide: Side; toSide: Side };
/** `x,y` = top-left. */
export type Rect = { x: number; y: number; w: number; h: number };

export type LayoutOpts = {
  nodeWidth: (n: TreeNode) => number;
  /** Height of every node but the map root. */
  nodeHeight: number;
  /** Height of the map root; defaults to `nodeHeight`. */
  rootHeight?: number;
  hGap: number;
  vGap: number;
};

/**
 * A laid-out piece of the map in its own local frame. Its bounds are [x0,x1]×[y0,y1]
 * (not normalised to 0, so `both` keeps the old arithmetic exactly). Child blocks are
 * referenced with a transform rather than copied, so placing a block costs O(1).
 */
export type RegionBox = {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** The block's top node (its owner), local frame. */
  anchor: Rect;
  nodes: (Rect & { id: string })[];
  edges: EdgeSpec[];
  /** Local point p → parent frame: x = sx * p.x + tx, y = p.y + ty. sx = -1 mirrors the block. */
  subs: { b: RegionBox; sx: 1 | -1; tx: number; ty: number }[];
  /** Never mirrored (flow, org): a mirrored placement keeps the slot but draws it unmirrored. */
  fixed?: boolean;
};

export const bw = (b: RegionBox) => b.x1 - b.x0;
export const bh = (b: RegionBox) => b.y1 - b.y0;
/** How far the block reaches above its owner node's top. */
export const lift = (b: RegionBox) => b.anchor.y - b.y0;

export class BlockBuilder {
  private nodes: RegionBox["nodes"] = [];
  private subs: RegionBox["subs"] = [];
  private edges: EdgeSpec[] = [];
  private x0 = Infinity;
  private y0 = Infinity;
  private x1 = -Infinity;
  private y1 = -Infinity;

  private grow(x: number, y: number, w: number, h: number) {
    if (x < this.x0) this.x0 = x;
    if (y < this.y0) this.y0 = y;
    if (x + w > this.x1) this.x1 = x + w;
    if (y + h > this.y1) this.y1 = y + h;
  }

  node(id: string, x: number, y: number, w: number, h: number): Rect {
    this.nodes.push({ id, x, y, w, h });
    this.grow(x, y, w, h);
    return { x, y, w, h };
  }

  /** Places `b` with its bounds' top-left at (x, y), mirrored if `flip`. Returns its anchor in this frame. */
  place(b: RegionBox, x: number, y: number, flip = false): Rect {
    const ty = y - b.y0;
    const a = b.anchor;
    this.grow(x, y, bw(b), bh(b));
    if (flip) {
      const tx = x + b.x1;
      this.subs.push({ b, sx: -1, tx, ty });
      return { x: tx - a.x - a.w, y: a.y + ty, w: a.w, h: a.h };
    }
    const tx = x - b.x0;
    this.subs.push({ b, sx: 1, tx, ty });
    return { x: a.x + tx, y: a.y + ty, w: a.w, h: a.h };
  }

  edge(from: string, to: string, style: EdgeStyle, fromSide: Side, toSide: Side) {
    this.edges.push({ from, to, style, fromSide, toSide });
  }

  build(anchor: Rect): RegionBox {
    return {
      x0: this.x0,
      y0: this.y0,
      x1: this.x1,
      y1: this.y1,
      anchor,
      nodes: this.nodes,
      edges: this.edges,
      subs: this.subs,
    };
  }
}

export type Ctx = {
  opts: LayoutOpts;
  w: (n: TreeNode) => number;
  h: (n: TreeNode) => number;
  /** Visible children (none when collapsed). */
  kids: (n: TreeNode) => TreeNode[];
  /** Whether `n` owns a nested region (a non-root node with its own valid layout). */
  isOwner: (n: TreeNode) => boolean;
  /** The nested region's box if `n` owns one, else null. Lays the region out: call once per node. */
  nested: (n: TreeNode) => RegionBox | null;
};

/** Each shape: lays out the whole region owned by `owner`. */
export type RegionLayout = (owner: TreeNode, ctx: Ctx) => RegionBox;
