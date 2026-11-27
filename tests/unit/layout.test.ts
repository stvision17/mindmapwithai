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
});
