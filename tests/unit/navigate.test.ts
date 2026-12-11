import { describe, expect, it } from "vitest";
import { navTarget } from "@/lib/mindmap/navigate";
import type { TreeNode } from "@/lib/mindmap/doc";
import type { Rect, Side } from "@/lib/mindmap/layouts/types";

// Builds a tree from `id: [children]`, an index like the editor's, and a layout where every node is visible.
function setup(shape: Record<string, string[]>, grow: Record<string, Side>, collapsed: string[] = []) {
  const make = (id: string): TreeNode =>
    ({ id, text: id, collapsed: collapsed.includes(id), children: (shape[id] ?? []).map(make) }) as unknown as TreeNode;
  const root = make("root");
  const index = new Map<string, { node: TreeNode; parentId: string | null; depth: number }>();
  const positions: Record<string, Rect> = {};
  const walk = (n: TreeNode, parentId: string | null, depth: number, hidden: boolean) => {
    index.set(n.id, { node: n, parentId, depth });
    // Drawn side: left-growing nodes left of the root, the rest right of it (or below, same x).
    const x = n.id === "root" ? 0 : grow[n.id] === "left" ? -100 : grow[n.id] === "bottom" ? 0 : 100;
    if (!hidden) positions[n.id] = { x, y: 0, w: 10, h: 10 };
    for (const c of n.children) walk(c, n.id, depth + 1, hidden || n.collapsed);
  };
  walk(root, null, 0, false);
  const g = (id: string): Side => grow[id] ?? "right";
  const growAll = Object.fromEntries([...index.keys()].map((id) => [id, g(id)]));
  return (cmd: "navUp" | "navDown" | "navLeft" | "navRight", cur: string) => navTarget(cmd, cur, "root", index, growAll, positions);
}

describe("arrow navigation: up/down = same level, left/right = level change", () => {
  // root → A (right) [A1, A2], B (left) [B1], C (right) [C1]
  const shape = { root: ["A", "B", "C"], A: ["A1", "A2"], B: ["B1"], C: ["C1"] };
  const both = { B: "left", B1: "left" } as Record<string, Side>;

  it("right-side branch: → goes to the first child, ← to the parent", () => {
    const nav = setup(shape, both);
    expect(nav("navRight", "A")).toEqual({ id: "A1" });
    expect(nav("navLeft", "A1")).toEqual({ id: "A" });
    expect(nav("navLeft", "A")).toEqual({ id: "root" });
    expect(nav("navRight", "A1")).toBeNull(); // leaf
  });

  it("left-side branch is mirrored: ← goes deeper, → goes up", () => {
    const nav = setup(shape, both);
    expect(nav("navLeft", "B")).toEqual({ id: "B1" });
    expect(nav("navRight", "B1")).toEqual({ id: "B" });
    expect(nav("navRight", "B")).toEqual({ id: "root" });
  });

  it("root: → first right-side child, ← first left-side child, ↑↓ nothing", () => {
    const nav = setup(shape, both);
    expect(nav("navRight", "root")).toEqual({ id: "A" });
    expect(nav("navLeft", "root")).toEqual({ id: "B" });
    expect(nav("navUp", "root")).toBeNull();
    expect(nav("navDown", "root")).toBeNull();
    expect(setup(shape, {})("navLeft", "root")).toBeNull(); // nothing on the left
  });

  it("↑↓ walk the whole level across branches, right side before left, and stop at the ends", () => {
    const nav = setup(shape, both);
    expect(nav("navDown", "A")).toEqual({ id: "C" }); // B is on the left side
    expect(nav("navDown", "C")).toEqual({ id: "B" });
    expect(nav("navDown", "B")).toBeNull();
    expect(nav("navUp", "A")).toBeNull();
    expect(nav("navDown", "A2")).toEqual({ id: "C1" }); // cousin
    expect(nav("navDown", "C1")).toEqual({ id: "B1" });
    expect(nav("navUp", "B1")).toEqual({ id: "C1" });
  });

  it("downward layouts (org): → deeper, ← up", () => {
    const g = Object.fromEntries(["root", "A", "B", "C", "A1", "A2", "B1", "C1"].map((id) => [id, "bottom"])) as Record<string, Side>;
    const nav = setup(shape, g);
    expect(nav("navRight", "root")).toEqual({ id: "A" });
    expect(nav("navRight", "A")).toEqual({ id: "A1" });
    expect(nav("navLeft", "A1")).toEqual({ id: "A" });
    expect(nav("navDown", "A2")).toEqual({ id: "B1" });
  });

  it("a collapsed node: the deeper key opens it into its first child; hidden nodes are skipped by ↑↓", () => {
    const nav = setup(shape, both, ["A"]);
    expect(nav("navRight", "A")).toEqual({ id: "A1", expand: true });
    expect(nav("navUp", "C1")).toBeNull(); // A1/A2 are hidden
    expect(nav("navDown", "C1")).toEqual({ id: "B1" });
  });
});

describe("arrow navigation on a real layout", () => {
  it("a left-side branch with its own 조직도 shape still counts as the left side", async () => {
    const Y = await import("yjs");
    const { fromOutline } = await import("@/lib/mindmap/outline");
    const { getTree, updateNode } = await import("@/lib/mindmap/doc");
    const { layoutMap } = await import("@/lib/mindmap/layouts");
    const doc = new Y.Doc();
    // No layout = 양쪽 펼침: A right, B left, C right.
    fromOutline(doc, ["- T", "  - A", "  - B", "    - B1", "  - C"].join("\n"));
    const byText = (t: TreeNode, s: string): TreeNode => (t.text === s ? t : t.children.map((c) => byText(c, s)).find(Boolean)!) ;
    updateNode(doc, byText(getTree(doc), "B").id, { layout: "org" });
    const tree = getTree(doc);
    const { positions, grow } = layoutMap(tree, { nodeWidth: () => 80, nodeHeight: 44, rootHeight: 56, hGap: 64, vGap: 14 });
    const index = new Map<string, { node: TreeNode; parentId: string | null; depth: number }>();
    const walk = (n: TreeNode, parentId: string | null, depth: number) => {
      index.set(n.id, { node: n, parentId, depth });
      n.children.forEach((c) => walk(c, n.id, depth + 1));
    };
    walk(tree, null, 0);
    const id = (s: string) => byText(tree, s).id;
    expect(positions[id("B")].x).toBeLessThan(positions[tree.id].x); // drawn on the left
    const nav = (cmd: "navUp" | "navDown" | "navLeft" | "navRight", s: string) => navTarget(cmd, id(s), tree.id, index, grow, positions);
    expect(nav("navLeft", "T")).toEqual({ id: id("B") });
    expect(nav("navDown", "A")).toEqual({ id: id("C") });
    expect(nav("navDown", "C")).toEqual({ id: id("B") });
  });
});
