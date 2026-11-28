import { describe, expect, it } from "vitest";
import type { NodeData } from "@/lib/mindmap/doc";
import type { Position } from "@/lib/mindmap/layout";
import { buildFlowNodes, remoteMarks, type BuildInput, type NodeCache, type NodeInfo, type SelectionPeer } from "@/components/mindmap/flowNodes";

const N = 300;

function nodeData(i: number, text = `node ${i}`): NodeData {
  return {
    id: `n${i}`,
    parentId: i === 0 ? null : `n${Math.floor((i - 1) / 4)}`,
    text,
    order: i,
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
  };
}

/** A fresh index every call, like the editor's rebuild after any doc change. */
function makeIndex(textOf: (i: number) => string = (i) => `node ${i}`): Map<string, NodeInfo> {
  const index = new Map<string, NodeInfo>();
  for (let i = 0; i < N; i++) {
    const n = nodeData(i, textOf(i));
    index.set(n.id, { node: n, parentId: n.parentId, depth: i === 0 ? 0 : 1 + Math.floor(Math.log(i) / Math.log(4)), hue: "var(--branch-1)", descendants: 0 });
  }
  return index;
}

const positions: Record<string, Position> = Object.fromEntries(
  Array.from({ length: N }, (_, i) => [`n${i}`, { x: i * 10, y: i * 5, side: i === 0 ? "root" : "right" } as Position]),
);
const widths = new Map(Array.from({ length: N }, (_, i) => [`n${i}`, 120]));

function input(over: Partial<BuildInput> = {}): BuildInput {
  return {
    positions,
    index: makeIndex(),
    widths,
    rootHeight: 58,
    nodeHeight: 44,
    fallbackWidth: 64,
    selectedId: "n5",
    editingId: null,
    editable: true,
    remoteByNode: new Map(),
    drag: null,
    pressingId: null,
    ...over,
  };
}

const changed = (a: unknown[], b: unknown[]) => a.filter((x, i) => x !== b[i]).length;

describe("buildFlowNodes keeps unchanged nodes identical", () => {
  it("rebuilding from a fresh tree with the same values changes nothing", () => {
    const cache: NodeCache = new Map();
    const a = buildFlowNodes(input(), cache);
    const b = buildFlowNodes(input(), cache);
    expect(a).toHaveLength(N);
    expect(changed(a, b)).toBe(0);
  });

  it("a peer's cursor move keeps the marks map, so no node changes", () => {
    const peers: SelectionPeer[] = [{ clientId: 7, name: "밥", color: "var(--branch-2)", selectedNodeId: "n9" }];
    const marks = remoteMarks(peers, null);
    const cache: NodeCache = new Map();
    const a = buildFlowNodes(input({ remoteByNode: marks }), cache);
    // Cursor-only awareness updates produce a new peers array with equal selections.
    const marks2 = remoteMarks(peers.map((p) => ({ ...p })), marks);
    expect(marks2).toBe(marks);
    const b = buildFlowNodes(input({ remoteByNode: marks2 }), cache);
    expect(changed(a, b)).toBe(0);
    expect(b.find((n) => n.id === "n9")!.data.remote).toEqual([{ clientId: 7, name: "밥", color: "var(--branch-2)" }]);
  });

  it("a peer selecting another node re-renders only the two nodes involved", () => {
    const cache: NodeCache = new Map();
    const m1 = remoteMarks([{ clientId: 7, name: "밥", color: "c", selectedNodeId: "n9" }], null);
    const a = buildFlowNodes(input({ remoteByNode: m1 }), cache);
    const m2 = remoteMarks([{ clientId: 7, name: "밥", color: "c", selectedNodeId: "n10" }], m1);
    const b = buildFlowNodes(input({ remoteByNode: m2 }), cache);
    expect(changed(a, b)).toBe(2);
  });

  it("drag moves touch only the dragged subtree (and the drop target)", () => {
    const cache: NodeCache = new Map();
    const subtree = new Set(["n1", "n5", "n6", "n7", "n8"]);
    const a = buildFlowNodes(input(), cache);
    const b = buildFlowNodes(input({ drag: { subtree, dx: 0, dy: 0, target: null } }), cache);
    expect(changed(a, b)).toBe(subtree.size); // they become `dragging`
    const c = buildFlowNodes(input({ drag: { subtree, dx: 12, dy: 4, target: null } }), cache);
    expect(changed(b, c)).toBe(subtree.size);
    const d = buildFlowNodes(input({ drag: { subtree, dx: 30, dy: 9, target: "n2" } }), cache);
    expect(changed(c, d)).toBe(subtree.size + 1);
    expect(d.find((n) => n.id === "n1")!.position).toEqual({ x: 10 + 30, y: 5 - 22 + 9 });
  });

  it("a comment count change re-renders only that node", () => {
    const cache: NodeCache = new Map();
    const a = buildFlowNodes(input(), cache);
    const b = buildFlowNodes(input({ commentCounts: new Map([["n3", 2]]) }), cache);
    expect(changed(a, b)).toBe(1);
    expect(b.find((n) => n.id === "n3")!.data.comments).toBe(2);
    const c = buildFlowNodes(input({ commentCounts: new Map([["n3", 2]]) }), cache);
    expect(changed(b, c)).toBe(0);
  });

  it("an edit changes only the edited node; removed nodes leave the cache", () => {
    const cache: NodeCache = new Map();
    const a = buildFlowNodes(input(), cache);
    const b = buildFlowNodes(input({ index: makeIndex((i) => (i === 42 ? "고친 글" : `node ${i}`)) }), cache);
    expect(changed(a, b)).toBe(1);
    expect(b[42].data.n.text).toBe("고친 글");
    const fewer = Object.fromEntries(Object.entries(positions).slice(0, 100));
    buildFlowNodes(input({ positions: fewer }), cache);
    expect(cache.size).toBe(100);
  });

  it("selection and press only re-render the nodes they move between", () => {
    const cache: NodeCache = new Map();
    const a = buildFlowNodes(input({ selectedId: "n5" }), cache);
    const b = buildFlowNodes(input({ selectedId: "n6" }), cache);
    expect(changed(a, b)).toBe(2);
    const c = buildFlowNodes(input({ selectedId: "n6", pressingId: "n6" }), cache);
    expect(changed(b, c)).toBe(1);
  });

  it("multi-select marks every selected node, the primary once, and re-renders only the toggled node", () => {
    const cache: NodeCache = new Map();
    const a = buildFlowNodes(input({ selectedId: "n5", selectedIds: new Set(["n5"]) }), cache);
    const b = buildFlowNodes(input({ selectedId: "n5", selectedIds: new Set(["n5", "n9"]) }), cache);
    expect(changed(a, b)).toBe(1);
    expect(b.filter((n) => n.data.selected).map((n) => n.id).sort()).toEqual(["n5", "n9"]);
    expect(b.filter((n) => n.data.primary).map((n) => n.id)).toEqual(["n5"]);
    // The primary moves to the other node: both change, nothing else.
    const c = buildFlowNodes(input({ selectedId: "n9", selectedIds: new Set(["n5", "n9"]) }), cache);
    expect(changed(b, c)).toBe(2);
  });
});
