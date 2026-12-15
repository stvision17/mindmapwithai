import { describe, expect, it } from "vitest";
import type { NodeData } from "@/lib/mindmap/doc";
import type { EdgeSpec, Rect } from "@/lib/mindmap/layouts";
import {
  buildFlowEdges,
  buildFlowNodes,
  remoteMarks,
  type BuildInput,
  type NodeCache,
  type NodeInfo,
  type SelectionPeer,
} from "@/components/mindmap/flowNodes";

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
    path: null,
    file: null,
    imageUrl: null,
    checked: null,
    editedBy: null,
    editedKind: null,
    editedAt: null,
    layout: null,
    flag: null,
    meetingSpan: null,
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

/** Top-left boxes from the layout engine (the root is taller). */
const positions: Record<string, Rect> = Object.fromEntries(
  Array.from({ length: N }, (_, i) => [`n${i}`, { x: i * 10, y: i * 5, w: 120, h: i === 0 ? 58 : 44 }]),
);
const edges: EdgeSpec[] = Array.from({ length: N - 1 }, (_, k) => {
  const i = k + 1;
  return { from: `n${Math.floor((i - 1) / 4)}`, to: `n${i}`, style: "curve", fromSide: "right", toSide: "left" };
});

function input(over: Partial<BuildInput> = {}): BuildInput {
  return {
    positions,
    edges,
    index: makeIndex(),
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

  it("a 「확인 필요」 flag appearing or going re-renders that node only; the same reason in a fresh object does not", () => {
    const cache: NodeCache = new Map();
    const flagged = (reason: string | null) => {
      const index = makeIndex();
      const info = index.get("n3")!;
      index.set("n3", { ...info, node: { ...info.node, flag: reason === null ? null : { reason } } });
      return index;
    };
    const a = buildFlowNodes(input({ index: flagged(null) }), cache);
    const b = buildFlowNodes(input({ index: flagged("숫자 확인") }), cache);
    expect(changed(a, b)).toBe(1);
    expect(b.find((n) => n.id === "n3")!.data.n.flag).toEqual({ reason: "숫자 확인" });
    const c = buildFlowNodes(input({ index: flagged("숫자 확인") }), cache);
    expect(changed(b, c)).toBe(0);
    const d = buildFlowNodes(input({ index: flagged(null) }), cache);
    expect(changed(c, d)).toBe(1);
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
    expect(d.find((n) => n.id === "n1")!.position).toEqual({ x: 10 + 30, y: 5 + 9 });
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

  it("multi-select marks every selected node, the primary once, and re-renders only the toggled node and the primary (it leaves solo)", () => {
    const cache: NodeCache = new Map();
    const a = buildFlowNodes(input({ selectedId: "n5", selectedIds: new Set(["n5"]) }), cache);
    const b = buildFlowNodes(input({ selectedId: "n5", selectedIds: new Set(["n5", "n9"]) }), cache);
    expect(changed(a, b)).toBe(2); // n9 joins; n5 is no longer the only one (its full-text bubble hides)
    expect(b.find((n) => n.id === "n5")!.data.solo).toBe(false);
    expect(a.find((n) => n.id === "n5")!.data.solo).toBe(true);
    expect(b.filter((n) => n.data.selected).map((n) => n.id).sort()).toEqual(["n5", "n9"]);
    expect(b.filter((n) => n.data.primary).map((n) => n.id)).toEqual(["n5"]);
    // The primary moves to the other node: both change, nothing else.
    const c = buildFlowNodes(input({ selectedId: "n9", selectedIds: new Set(["n5", "n9"]) }), cache);
    expect(changed(b, c)).toBe(2);
  });
});

describe("buildFlowNodes uses the engine's boxes and edges", () => {
  it("places each node at its top-left box with the box's size", () => {
    const nodes = buildFlowNodes(input(), new Map());
    const root = nodes.find((n) => n.id === "n0")!;
    const n7 = nodes.find((n) => n.id === "n7")!;
    expect(root.position).toEqual({ x: 0, y: 0 });
    expect([root.width, root.height, root.data.height]).toEqual([120, 58, 58]);
    expect(n7.position).toEqual({ x: 70, y: 35 });
    expect([n7.width, n7.height, n7.data.width]).toEqual([120, 44, 120]);
    expect(n7.measured).toEqual({ width: 120, height: 44 });
  });

  it("each node knows the side its incoming edge attaches to (none for the root)", () => {
    const mixed: EdgeSpec[] = [
      { from: "n0", to: "n1", style: "curve", fromSide: "right", toSide: "left" },
      { from: "n0", to: "n2", style: "curve", fromSide: "left", toSide: "right" },
      { from: "n1", to: "n5", style: "elbow", fromSide: "bottom", toSide: "top" },
    ];
    const nodes = buildFlowNodes(input({ edges: mixed }), new Map());
    const inSide = (id: string) => nodes.find((n) => n.id === id)!.data.inSide;
    expect([inSide("n0"), inSide("n1"), inSide("n2"), inSide("n5")]).toEqual([null, "left", "right", "top"]);
  });

  it("each node knows the side its children grow from (from the engine, or right when not given)", () => {
    const nodes = buildFlowNodes(input({ grow: { n0: "bottom", n1: "left" } }), new Map());
    const grow = (id: string) => nodes.find((n) => n.id === id)!.data.grow;
    expect([grow("n0"), grow("n1"), grow("n2")]).toEqual(["bottom", "left", "right"]);
  });
});

describe("buildFlowEdges", () => {
  const index = makeIndex();
  const spec = (style: EdgeSpec["style"], fromSide: EdgeSpec["fromSide"], toSide: EdgeSpec["toSide"]): EdgeSpec => ({
    from: "n1",
    to: "n5",
    style,
    fromSide,
    toSide,
  });

  it("a curve is React Flow's default bezier between the sides' handles, as before", () => {
    const [right] = buildFlowEdges([spec("curve", "right", "left")], index, 1, null);
    expect(right).toMatchObject({ id: "e-n5", source: "n1", target: "n5", sourceHandle: "r-src", targetHandle: "l-tgt" });
    expect(right.type).toBeUndefined();
    expect(right.markerEnd).toBeUndefined();
    const [left] = buildFlowEdges([spec("curve", "left", "right")], index, 1, null);
    expect([left.sourceHandle, left.targetHandle]).toEqual(["l-src", "r-tgt"]);
  });

  it("routed edges (every style but a plain curve) are drawn by the mind edge from the engine's points", () => {
    const pts = [{ x: 1, y: 2 }, { x: 3, y: 4 }];
    const at = (r: Rect) => r;
    const [elbow, straight, arrow, curve] = buildFlowEdges(
      [
        { ...spec("elbow", "bottom", "top"), points: pts },
        { ...spec("straight", "right", "bottom"), points: pts },
        { ...spec("arrow", "right", "left"), points: pts },
        { ...spec("curve", "right", "left"), points: pts },
      ],
      index,
      1,
      null,
      { positions },
    );
    expect(elbow).toMatchObject({ type: "mind", sourceHandle: "b-src", targetHandle: "t-tgt" });
    expect(elbow.data).toMatchObject({ style: "elbow", points: pts, s0: { x: at(positions.n1).x + 60, y: positions.n1.y + 44 } });
    expect(straight).toMatchObject({ type: "mind", sourceHandle: "r-src", targetHandle: "b-tgt" });
    expect(straight.markerEnd).toBeUndefined();
    expect(arrow).toMatchObject({ type: "mind", markerEnd: { type: "arrowclosed" } });
    expect(curve).toMatchObject({ type: "mind", data: { style: "curve" } });
  });

  it("spines become their own edges, after the node edges, with their own id and label", () => {
    const out = buildFlowEdges([spec("straight", "right", "bottom")], index, 1, null, {
      positions,
      spines: [{ owner: "n1", to: "n5", shape: "fishbone", points: [{ x: 0, y: 0 }, { x: 9, y: 0 }] }],
    });
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({ id: "spine-n1", type: "spine", source: "n1", target: "n5", sourceHandle: "r-src", ariaLabel: "줄기" });
    expect(out[1].data).toMatchObject({ points: [{ x: 0, y: 0 }, { x: 9, y: 0 }], s0: { x: positions.n1.x + 120, y: positions.n1.y + 22 } });
    const flowOnly = buildFlowEdges([], index, 1, null, {
      positions,
      spines: [
        { owner: "n1", to: "n5", shape: "fishbone", points: [] },
        { owner: "n2", to: "n9", shape: "flow", points: [{ x: 0, y: 0 }, { x: 0, y: 9 }] },
      ],
    });
    expect(flowOnly).toHaveLength(1); // a spine with no line is skipped
    expect(flowOnly[0]).toMatchObject({ id: "spine-n2", sourceHandle: "b-src" });
  });

  it("strokes take the target's branch colour and depth, and fade while dragged", () => {
    const [e] = buildFlowEdges([spec("curve", "right", "left")], index, 2, new Set(["n5"]));
    expect(e.style).toMatchObject({ stroke: "var(--branch-1)", strokeWidth: 4, opacity: 0.45 });
    const [top] = buildFlowEdges([{ ...spec("curve", "right", "left"), from: "n0", to: "n1" }], index, 1, null);
    expect(top.style).toMatchObject({ strokeWidth: 3, opacity: 1 });
  });
});
