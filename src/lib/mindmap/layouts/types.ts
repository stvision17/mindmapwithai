import type { LayoutKind, TreeNode } from "../doc";

export type Side = "left" | "right" | "top" | "bottom";
export type EdgeStyle = "curve" | "elbow" | "straight" | "arrow";
export type Point = { x: number; y: number };
export type EdgeSpec = {
  from: string;
  to: string;
  style: EdgeStyle;
  fromSide: Side;
  toSide: Side;
  /** The shape (region kind) that drew this edge. */
  shape?: LayoutKind;
  /**
   * The route from its start point, without the end: the line ends at the middle of the
   * target's `toSide` (see `routeOf`). Absent only on a plain `curve`, which is React Flow's
   * default bezier between the two sides. A `curve` with points is a bezier to points[1]
   * followed by straight lines.
   */
  points?: Point[];
};
/**
 * A shape's backbone line (the fishbone spine, the flow spine), drawn apart from the edges.
 * `to` is the owner's last child, so a renderer has a node at each end.
 */
export type SpineSpec = { owner: string; to: string; shape: LayoutKind; points: Point[] };
/** `x,y` = top-left. */
export type Rect = { x: number; y: number; w: number; h: number };

/** The middle of one side of a box. */
export function sideMid(r: Rect, side: Side): Point {
  if (side === "left") return { x: r.x, y: r.y + r.h / 2 };
  if (side === "right") return { x: r.x + r.w, y: r.y + r.h / 2 };
  if (side === "top") return { x: r.x + r.w / 2, y: r.y };
  return { x: r.x + r.w / 2, y: r.y + r.h };
}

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
  /** `grow`: the side the node's children come out of (where its collapse button goes). */
  nodes: (Rect & { id: string; grow: Side })[];
  edges: EdgeSpec[];
  spines: SpineSpec[];
  /** Local point p → parent frame: x = sx * p.x + tx, y = p.y + ty. sx = -1 mirrors the block. */
  subs: { b: RegionBox; sx: 1 | -1; tx: number; ty: number }[];
  /** Never mirrored (flow, org): a mirrored placement keeps the slot but draws it unmirrored. */
  fixed?: boolean;
  /** Set on a region's box: the shape that laid it out. Inner blocks inherit it. */
  kind?: LayoutKind;
};

export const bw = (b: RegionBox) => b.x1 - b.x0;
export const bh = (b: RegionBox) => b.y1 - b.y0;
/** How far the block reaches above its owner node's top. */
export const lift = (b: RegionBox) => b.anchor.y - b.y0;

export class BlockBuilder {
  private nodes: RegionBox["nodes"] = [];
  private subs: RegionBox["subs"] = [];
  private edges: EdgeSpec[] = [];
  private spines: SpineSpec[] = [];
  private x0 = Infinity;
  private y0 = Infinity;
  private x1 = -Infinity;
  private y1 = -Infinity;

  private extend(x: number, y: number, w: number, h: number) {
    if (x < this.x0) this.x0 = x;
    if (y < this.y0) this.y0 = y;
    if (x + w > this.x1) this.x1 = x + w;
    if (y + h > this.y1) this.y1 = y + h;
  }

  node(id: string, x: number, y: number, w: number, h: number, grow: Side): Rect {
    this.nodes.push({ id, x, y, w, h, grow });
    this.extend(x, y, w, h);
    return { x, y, w, h };
  }

  /** Places `b` with its bounds' top-left at (x, y), mirrored if `flip`. Returns its anchor in this frame. */
  place(b: RegionBox, x: number, y: number, flip = false): Rect {
    const ty = y - b.y0;
    const a = b.anchor;
    this.extend(x, y, bw(b), bh(b));
    if (flip) {
      const tx = x + b.x1;
      this.subs.push({ b, sx: -1, tx, ty });
      return { x: tx - a.x - a.w, y: a.y + ty, w: a.w, h: a.h };
    }
    const tx = x - b.x0;
    this.subs.push({ b, sx: 1, tx, ty });
    return { x: a.x + tx, y: a.y + ty, w: a.w, h: a.h };
  }

  edge(from: string, to: string, style: EdgeStyle, fromSide: Side, toSide: Side, points?: Point[]) {
    this.edges.push(points ? { from, to, style, fromSide, toSide, points } : { from, to, style, fromSide, toSide });
  }

  spine(owner: string, to: string, shape: LayoutKind, points: Point[]) {
    this.spines.push({ owner, to, shape, points });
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
      spines: this.spines,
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
