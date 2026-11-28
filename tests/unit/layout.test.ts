import { describe, it, expect } from "vitest";
import { layoutTree } from "@/lib/mindmap/layout";
import type { TreeNode } from "@/lib/mindmap/doc";

let n = 0;
function node(id: string, children: TreeNode[] = [], collapsed = false): TreeNode {
  return {
    id,
    parentId: null,
    text: id,
    order: n++,
    collapsed,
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
  };
}
const opts = { nodeWidth: () => 100, nodeHeight: 30, hGap: 40, vGap: 10 };

describe("layoutTree", () => {
  it("root at origin", () => {
    const { positions } = layoutTree(node("r"), opts);
    expect(positions.r).toEqual({ x: 0, y: 0, side: "root" });
  });

  it("alternates sides", () => {
    const t = node("r", [node("a"), node("b"), node("c"), node("d")]);
    const { positions: p } = layoutTree(t, opts);
    expect([p.a, p.b, p.c, p.d].map((q) => q.side)).toEqual(["right", "left", "right", "left"]);
    expect(p.a.x).toBeGreaterThan(0);
    expect(p.b.x).toBeLessThan(0);
  });

  it("omits descendants of collapsed nodes", () => {
    const t = node("r", [node("a", [node("a1")], true), node("b", [node("b1")])]);
    const { positions: p } = layoutTree(t, opts);
    expect(p.a).toBeDefined();
    expect(p.a1).toBeUndefined();
    expect(p.b1).toBeDefined();
  });

  it("same side nodes in the same column do not overlap vertically", () => {
    const t = node("r", [
      node("a", [node("a1"), node("a2"), node("a3")]),
      node("b"),
      node("c", [node("c1"), node("c2")]),
      node("d"),
      node("e", [node("e1")]),
    ]);
    const { positions: p } = layoutTree(t, opts);
    const cols: Record<string, number[]> = {};
    for (const q of Object.values(p)) (cols[`${q.side}:${q.x}`] ??= []).push(q.y);
    for (const ys of Object.values(cols)) {
      const s = [...ys].sort((a, b) => a - b);
      for (let i = 1; i < s.length; i++) expect(s[i] - s[i - 1]).toBeGreaterThanOrEqual(30);
    }
  });

  it("mixed widths: no rectangle overlap among same-side nodes", () => {
    const widths: Record<string, number> = { A: 400, B: 50 };
    const w = (x: TreeNode) => widths[x.id] ?? 80;
    const t = node("r", [
      node("A"),
      node("Z"),
      node("B", [node("b1"), node("b2"), node("b3"), node("b4"), node("b5")]),
      node("Y", [node("y1", [node("y11"), node("y12")])]),
      node("C", [node("c1"), node("c2")]),
    ]);
    const { positions: p } = layoutTree(t, { ...opts, nodeWidth: w });
    const all: TreeNode[] = [];
    const walk = (x: TreeNode) => (all.push(x), x.children.forEach(walk));
    walk(t);
    const rects = all
      .filter((x) => p[x.id].side !== "root")
      .map((x) => ({ id: x.id, side: p[x.id].side, x0: p[x.id].x, x1: p[x.id].x + w(x), y0: p[x.id].y - 15, y1: p[x.id].y + 15 }));
    for (let i = 0; i < rects.length; i++)
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i], b = rects[j];
        if (a.side !== b.side) continue;
        const overlap = a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
        expect(overlap, `${a.id} overlaps ${b.id}`).toBe(false);
      }
  });
});
