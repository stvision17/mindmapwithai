import { describe, it, expect } from "vitest";
import { hierarchy, tree } from "d3-hierarchy";
import { layoutTree } from "@/lib/mindmap/layout";
import { layoutMap, effectiveLayout, type LayoutOpts, type Rect } from "@/lib/mindmap/layouts";
import { LAYOUT_KINDS, type LayoutKind, type TreeNode } from "@/lib/mindmap/doc";

let order = 0;
function node(id: string, children: TreeNode[] = [], extra: Partial<TreeNode> = {}): TreeNode {
  return {
    id,
    parentId: null,
    text: id,
    order: order++,
    collapsed: false,
    color: null,
    emoji: null,
    icon: null,
    note: "",
    link: null,
    imageUrl: null,
    checked: null,
    editedBy: null,
    editedKind: null,
    editedAt: null,
    layout: null,
    children,
    ...extra,
  };
}

// Sizes as the editor uses them (nodeVisuals BASE at scale 1).
const NH = 44;
const RH = 58;
const base = { nodeHeight: NH, rootHeight: RH, hGap: 64, vGap: 14 };

// ---- The pre-Task-6 layoutTree, verbatim, as the reference for `both`.
type OldPos = { x: number; y: number; side: "left" | "right" | "root" };
function oldLayoutTree(
  tree_: TreeNode,
  opts: { nodeWidth: (n: TreeNode) => number; nodeHeight: number; hGap: number; vGap: number },
): { positions: Record<string, OldPos> } {
  const positions: Record<string, OldPos> = { [tree_.id]: { x: 0, y: 0, side: "root" } };
  if (tree_.collapsed) return { positions };
  const sides: Record<"left" | "right", TreeNode[]> = { right: [], left: [] };
  tree_.children.forEach((c, i) => sides[i % 2 === 0 ? "right" : "left"].push(c));
  const rootWidth = opts.nodeWidth(tree_);
  for (const side of ["right", "left"] as const) {
    if (sides[side].length === 0) continue;
    const virtualRoot: TreeNode = { ...tree_, children: sides[side] };
    const h = hierarchy<TreeNode>(virtualRoot, (n) => (n.collapsed ? [] : n.children));
    const layout = tree<TreeNode>().nodeSize([opts.nodeHeight + opts.vGap, 1]).separation(() => 1);
    layout(h);
    const rootY = h.x ?? 0;
    const maxW: number[] = [];
    h.each((d) => {
      if (d.depth === 0) return;
      maxW[d.depth] = Math.max(maxW[d.depth] ?? 0, opts.nodeWidth(d.data));
    });
    const offset: number[] = [];
    let acc = opts.hGap;
    for (let d = 1; d < maxW.length; d++) {
      offset[d] = acc;
      acc += maxW[d] + opts.hGap;
    }
    h.each((d) => {
      if (d.depth === 0) return;
      const width = opts.nodeWidth(d.data);
      const x = side === "right" ? rootWidth + offset[d.depth] : -offset[d.depth] - width;
      positions[d.data.id] = { x, y: (d.x ?? 0) - rootY, side };
    });
  }
  return { positions };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function walk(t: TreeNode, f: (n: TreeNode, depth: number, visible: boolean) => void, depth = 0, visible = true) {
  f(t, depth, visible);
  for (const c of t.children) walk(c, f, depth + 1, visible && !t.collapsed);
}

/** Random tree: up to `max` nodes, depth ≤ `maxDepth`, random own layouts below the root, random collapsed. */
function randomTree(rand: () => number, rootKind: LayoutKind, max = 120, maxDepth = 5) {
  let count = 1;
  const widths: Record<string, number> = {};
  const mk = (id: string, depth: number): TreeNode => {
    widths[id] = 40 + Math.floor(rand() * 220);
    const n = node(id);
    if (depth > 0) {
      const r = rand();
      if (r < 0.3) n.layout = LAYOUT_KINDS[Math.floor(rand() * LAYOUT_KINDS.length)];
      n.collapsed = rand() < 0.08;
    }
    if (depth < maxDepth) {
      const k = Math.floor(rand() * (depth === 0 ? 8 : 5));
      for (let i = 0; i < k && count < max; i++) {
        count++;
        n.children.push(mk(`${id}.${i}`, depth + 1));
      }
    }
    return n;
  };
  const t = mk("r", 0);
  t.layout = rootKind;
  return { t, widths };
}

function firstOverlap(p: Record<string, Rect>): string | null {
  const ids = Object.keys(p);
  const eps = 1e-6;
  for (let i = 0; i < ids.length; i++)
    for (let j = i + 1; j < ids.length; j++) {
      const a = p[ids[i]];
      const b = p[ids[j]];
      if (a.x < b.x + b.w - eps && b.x < a.x + a.w - eps && a.y < b.y + b.h - eps && b.y < a.y + a.h - eps)
        return `${ids[i]} ${JSON.stringify(a)} overlaps ${ids[j]} ${JSON.stringify(b)}`;
    }
  return null;
}

function bothFixtures() {
  const widths: Record<string, number> = { r: 180, A: 400, B: 50, b3: 210, y11: 120 };
  const nodeWidth = (n: TreeNode) => widths[n.id] ?? 96;
  const fixtures: TreeNode[] = [
    node("r", [node("a", [node("a1"), node("a2"), node("a3")]), node("b"), node("c", [node("c1"), node("c2")]), node("d")]),
    node("r", [
      node("A"),
      node("Z"),
      node("B", [node("b1"), node("b2"), node("b3", [node("b31")]), node("b4"), node("b5")]),
      node("Y", [node("y1", [node("y11"), node("y12")])]),
      node("C", [node("c1"), node("c2")], { collapsed: true }),
      node("D", [node("d1", [node("d11", [node("d111"), node("d112")])]), node("d2")]),
    ]),
    node("r", [
      node("p", [node("p1", [node("p11"), node("p12"), node("p13")]), node("p2")]),
      node("q", [node("q1"), node("q2", [node("q21")]), node("q3"), node("q4")]),
      node("s"),
      node("u", [node("u1", [], { collapsed: true })]),
      node("v", [node("v1", [node("v11")]), node("v2", [node("v21", [node("v211")])])]),
    ]),
  ];
  return { nodeWidth, fixtures };
}

const centreY = (r: Rect) => r.y + r.h / 2;

describe("effectiveLayout", () => {
  it("root null counts as both; both/radial on a non-root node are ignored", () => {
    expect(effectiveLayout(node("r"), true)).toBe("both");
    expect(effectiveLayout(node("r", [], { layout: "radial" }), true)).toBe("radial");
    expect(effectiveLayout(node("a", [], { layout: "both" }), false)).toBeNull();
    expect(effectiveLayout(node("a", [], { layout: "radial" }), false)).toBeNull();
    expect(effectiveLayout(node("a", [], { layout: "flow" }), false)).toBe("flow");
    expect(effectiveLayout(node("a", [], { layout: "bogus" as LayoutKind }), false)).toBeNull();
    expect(effectiveLayout(node("r", [], { layout: "bogus" as LayoutKind }), true)).toBe("both");
  });
});

describe("layoutMap", () => {
  it("both reproduces the old layoutTree positions", () => {
    const { nodeWidth, fixtures } = bothFixtures();
    for (const t of fixtures) {
      const old = oldLayoutTree(t, { nodeWidth, nodeHeight: NH, hGap: base.hGap, vGap: base.vGap }).positions;
      const { positions } = layoutMap(t, { ...base, nodeWidth });
      const expected: Record<string, Rect> = {};
      for (const [id, p] of Object.entries(old)) {
        const root = id === t.id;
        const h = root ? RH : NH;
        // Old: x = left edge, y = vertical centre, root centre at 0. New: top-left, root top-left at 0.
        expected[id] = { x: p.x, y: root ? 0 : p.y - NH / 2 + RH / 2, w: nodeWidth({ id } as TreeNode), h };
      }
      expect(positions).toEqual(expected);
    }
  });

  it("the old-editor layoutTree wrapper still matches the old function (layouts ignored)", () => {
    const { nodeWidth, fixtures } = bothFixtures();
    const opts = { nodeWidth, nodeHeight: NH, hGap: base.hGap, vGap: base.vGap };
    for (const t of fixtures) {
      t.layout = "org";
      t.children[0].layout = "flow";
      const old = oldLayoutTree(t, opts).positions;
      const now = layoutTree(t, opts).positions;
      expect(Object.keys(now).sort()).toEqual(Object.keys(old).sort());
      for (const id of Object.keys(old)) {
        expect(now[id].side, id).toBe(old[id].side);
        expect(now[id].x, id).toBeCloseTo(old[id].x, 9);
        expect(now[id].y, id).toBeCloseTo(old[id].y, 9);
      }
    }
  });

  it("no two node boxes overlap", () => {
    for (const kind of LAYOUT_KINDS) {
      for (let s = 0; s < 50; s++) {
        const seed = 1000 * LAYOUT_KINDS.indexOf(kind) + s;
        const { t, widths } = randomTree(mulberry32(seed), kind);
        const opts: LayoutOpts = { ...base, nodeWidth: (n) => widths[n.id] };
        const { positions, edges } = layoutMap(t, opts);
        const msg = `kind=${kind} seed=${seed}`;
        // Exactly the visible nodes are placed, sized as given, root at (0,0).
        const visible: string[] = [];
        walk(t, (n, _d, v) => v && visible.push(n.id));
        expect(Object.keys(positions).sort(), msg).toEqual(visible.sort());
        expect(positions.r.x, msg).toBe(0);
        expect(positions.r.y, msg).toBe(0);
        // Every visible non-root node is the target of exactly one edge.
        const into: Record<string, number> = {};
        for (const e of edges) {
          into[e.to] = (into[e.to] ?? 0) + 1;
          expect(positions[e.from], msg).toBeDefined();
        }
        for (const id of visible) expect(into[id] ?? 0, `${msg} edges into ${id}`).toBe(id === "r" ? 0 : 1);
        expect(firstOverlap(positions), msg).toBeNull();
      }
    }
  });

  it("a branch's own layout applies to it and below; a deeper own layout wins", () => {
    const t = node("r", [
      node("a", [node("a1", [node("a11"), node("a12")], { layout: "right" }), node("a2", [node("a21"), node("a22")])], {
        layout: "org",
      }),
      node("b", [node("b1"), node("b2")]),
    ]);
    const { positions: p } = layoutMap(t, { ...base, nodeWidth: () => 100 });
    // a is org: its children in one row below it.
    expect(p.a1.y).toBe(p.a2.y);
    expect(p.a1.y).toBeGreaterThan(p.a.y + p.a.h);
    expect(p.a2.x).toBeGreaterThan(p.a1.x);
    // a2 inherits org (its leaves listed below it).
    expect(p.a21.y).toBeGreaterThan(p.a2.y + p.a2.h);
    expect(p.a22.y).toBeGreaterThan(p.a21.y);
    // a1 has its own right: its children stacked to its right.
    expect(p.a11.x).toBeGreaterThan(p.a1.x + p.a1.w);
    expect(p.a12.x).toBe(p.a11.x);
    expect(p.a12.y).toBeGreaterThan(p.a11.y);
    // b inherits the root's both: its children sit in the next column on b's side, stacked.
    expect(p.b.x).toBeLessThan(0);
    expect(p.b1.x + p.b1.w).toBeLessThan(p.b.x);
    expect(p.b1.x).toBe(p.b2.x);
  });

  it("a depth-1 node inheriting flow lays its children out in one row", () => {
    const t = node("r", [node("a", [node("a1"), node("a2"), node("a3")]), node("b", [node("b1")])], { layout: "flow" });
    const { positions: p } = layoutMap(t, { ...base, nodeWidth: () => 90 });
    expect(p.a2.y).toBe(p.a1.y);
    expect(p.a3.y).toBe(p.a1.y);
    expect(p.a1.x).toBeLessThan(p.a2.x);
    expect(p.a2.x).toBeLessThan(p.a3.x);
    // Level-1 items go down a spine.
    expect(p.b.y).toBeGreaterThan(p.a1.y);
    expect(p.b.x).toBe(p.a.x);
    expect(p.a.y).toBeGreaterThan(p.r.y + p.r.h);
  });

  it("both/radial on a non-root node are ignored (inherit)", () => {
    const build = (k: LayoutKind | null) =>
      node("r", [node("a", [node("a1", [node("a11")]), node("a2")], { layout: k }), node("b")], { layout: "right" });
    const w = { ...base, nodeWidth: () => 80 };
    const ref = layoutMap(build(null), w);
    expect(layoutMap(build("both"), w)).toEqual(ref);
    expect(layoutMap(build("radial"), w)).toEqual(ref);
    // And `right` really is right: a's children to its right, stacked.
    expect(ref.positions.a1.x).toBeGreaterThan(ref.positions.a.x + 80);
    expect(ref.positions.a2.y).toBeGreaterThan(ref.positions.a1.y);
  });

  it("flow: steps of a level-1 item are in one row left→right in sibling order, with arrow edges between neighbours", () => {
    const t = node(
      "r",
      [
        node("t1", [node("s1", [node("i1"), node("i2")]), node("s2"), node("s3", [node("i3")]), node("s4")]),
        node("t2", [node("u1"), node("u2")]),
      ],
      { layout: "flow" },
    );
    const widths: Record<string, number> = { s1: 60, s2: 150, s3: 80, i1: 200 };
    const { positions: p, edges } = layoutMap(t, { ...base, nodeWidth: (n) => widths[n.id] ?? 100 });
    const steps = ["s1", "s2", "s3", "s4"];
    for (let i = 1; i < steps.length; i++) {
      expect(centreY(p[steps[i]])).toBe(centreY(p[steps[0]]));
      expect(p[steps[i]].x).toBeGreaterThan(p[steps[i - 1]].x + p[steps[i - 1]].w);
    }
    // A step's list (i1 is wider than s1) never runs under the next step.
    expect(p.s2.x).toBeGreaterThan(p.i1.x + p.i1.w);
    const arrows = edges.filter((e) => e.style === "arrow").map((e) => `${e.from}>${e.to}`);
    expect(arrows).toEqual(["s1>s2", "s2>s3", "s3>s4", "u1>u2"]);
    for (const e of edges.filter((e) => e.style === "arrow")) {
      expect(e.fromSide).toBe("right");
      expect(e.toSide).toBe("left");
    }
    // Items under a step are a vertical list.
    expect(p.i1.y).toBeGreaterThan(p.s1.y + p.s1.h);
    expect(p.i2.y).toBeGreaterThan(p.i1.y);
    expect(p.i2.x).toBe(p.i1.x);
    // Next topic is below the whole first row.
    expect(p.t2.y).toBeGreaterThan(p.i2.y + p.i2.h);
  });

  it("flow and org read left→right even where the map grows left (left side of both, left half of radial)", () => {
    const flowKids = () => [node("t", [node("s1", [node("i1")]), node("s2"), node("s3")])];
    const check = (p: Record<string, Rect>, edges: { from: string; to: string; style: string; fromSide: string; toSide: string }[], owner: string) => {
      expect(p.s1.x).toBeGreaterThan(p[owner].x);
      expect(p.s2.x).toBeGreaterThan(p.s1.x + p.s1.w);
      expect(p.s3.x).toBeGreaterThan(p.s2.x + p.s2.w);
      expect(p.i1.x).toBeGreaterThan(p.s1.x);
      const arrows = edges.filter((e) => e.style === "arrow");
      expect(arrows.map((e) => `${e.from}>${e.to}`)).toEqual(["s1>s2", "s2>s3"]);
      for (const e of arrows) expect([e.fromSide, e.toSide]).toEqual(["right", "left"]);
    };
    const w = { ...base, nodeWidth: () => 90 };
    // Flow branch on the left side of both.
    const a = layoutMap(node("r", [node("x"), node("f", flowKids(), { layout: "flow" })]), w);
    expect(a.positions.f.x).toBeLessThan(0);
    check(a.positions, a.edges, "f");
    // Flow inside a right branch that is itself on the left side (mirrored).
    const b = layoutMap(
      node("r", [node("x"), node("g", [node("f", flowKids(), { layout: "flow" })], { layout: "right" })]),
      w,
    );
    expect(b.positions.f.x + 90).toBeLessThan(b.positions.g.x);
    check(b.positions, b.edges, "f");
    // Flow on the left half of radial.
    const c = layoutMap(node("r", [node("x"), node("y"), node("z"), node("f", flowKids(), { layout: "flow" })], { layout: "radial" }), w);
    expect(c.positions.f.x + 90).toBeLessThan(0);
    check(c.positions, c.edges, "f");
    // Org on the left side keeps sibling order left→right; right on the left side grows left.
    const d = layoutMap(
      node("r", [node("x"), node("o", [node("o1", [node("o11")]), node("o2", [node("o21")])], { layout: "org" }), node("y"), node("q", [node("q1")], { layout: "right" })]),
      w,
    );
    expect(d.positions.o2.x).toBeGreaterThan(d.positions.o1.x);
    expect(d.positions.q1.x + 90).toBeLessThan(d.positions.q.x);
  });

  it("shapes: org row below, fishbone alternates above/below a spine, radial surrounds the root", () => {
    const kids = () => [node("a", [node("a1")]), node("b"), node("c"), node("d")];
    const w = { ...base, nodeWidth: () => 80 };
    const org = layoutMap(node("r", kids(), { layout: "org" }), w).positions;
    expect(new Set(["a", "b", "c", "d"].map((id) => org[id].y)).size).toBe(1);
    expect(org.a.y).toBeGreaterThan(RH);
    const fish = layoutMap(node("r", kids(), { layout: "fishbone" }), w).positions;
    const spine = RH / 2;
    expect(fish.a.y + fish.a.h).toBeLessThan(spine);
    expect(fish.b.y).toBeGreaterThan(spine);
    expect(fish.c.y + fish.c.h).toBeLessThan(spine);
    expect(fish.a.x).toBeGreaterThan(80);
    expect(fish.c.x).toBeGreaterThan(fish.a.x);
    const rad = layoutMap(node("r", kids(), { layout: "radial" }), w).positions;
    const cx = 40;
    const cy = RH / 2;
    const quadrants = new Set(
      ["a", "b", "c", "d"].map((id) => {
        const q = rad[id];
        return `${Math.sign(Math.round(q.x + q.w / 2 - cx))},${Math.sign(Math.round(q.y + q.h / 2 - cy))}`;
      }),
    );
    expect(quadrants.size).toBe(4);
  });

  it("collapsed nodes hide their descendants in every shape", () => {
    for (const k of LAYOUT_KINDS) {
      const t = node("r", [node("a", [node("a1")], { collapsed: true }), node("b", [node("b1")])], { layout: k });
      const { positions, edges } = layoutMap(t, { ...base, nodeWidth: () => 70 });
      expect(Object.keys(positions).sort(), k).toEqual(["a", "b", "b1", "r"]);
      expect(edges.some((e) => e.to === "a1"), k).toBe(false);
    }
    const t = node("r", [node("a")], { collapsed: true, layout: "org" });
    expect(layoutMap(t, { ...base, nodeWidth: () => 70 })).toEqual({
      positions: { r: { x: 0, y: 0, w: 70, h: RH } },
      edges: [],
    });
  });

  it("1000-node tree is fast", () => {
    const rand = mulberry32(42);
    const widths: Record<string, number> = {};
    let count = 0;
    const mk = (id: string, depth: number): TreeNode => {
      count++;
      widths[id] = 40 + Math.floor(rand() * 220);
      const n = node(id);
      const k = depth === 0 ? 12 : depth < 4 ? 1 + Math.floor(rand() * 5) : 0;
      for (let i = 0; i < k && count < 1000; i++) n.children.push(mk(`${id}.${i}`, depth + 1));
      return n;
    };
    const t = mk("r", 0);
    while (count < 1000) t.children.push(mk(`r.x${count}`, 3));
    const opts: LayoutOpts = { ...base, nodeWidth: (n) => widths[n.id] };
    const timings: Record<string, number> = {};
    for (const k of LAYOUT_KINDS) {
      t.layout = k;
      for (let i = 0; i < 3; i++) layoutMap(t, opts); // warm up
      const runs: number[] = [];
      for (let i = 0; i < 9; i++) {
        const t0 = performance.now();
        layoutMap(t, opts);
        runs.push(performance.now() - t0);
      }
      runs.sort((a, b) => a - b);
      timings[k] = Math.round(runs[4] * 100) / 100;
    }
    console.log(`layoutMap 1000 nodes, median ms: ${JSON.stringify(timings)}`);
    expect(Object.keys(layoutMap(t, opts).positions).length).toBe(1000);
  });
});
