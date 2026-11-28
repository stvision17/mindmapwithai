import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addChild, addChildWithOrder, getTree, initDoc } from "@/lib/mindmap/doc";
import {
  MAX_BRANCHES,
  MAX_MAP_NODES,
  addOutline,
  applyDelete,
  applyMove,
  applyUpdate,
  diffSnapshots,
  flattenTree,
  parseBranchOutline,
  snapshotOf,
  type Snapshot,
} from "@/server/mcp/mapOps";

const node = (text: string, parentId: string | null, order: number, note = "") => ({ text, note, parentId, order });

describe("diffSnapshots", () => {
  it("reports added, updated, moved and deleted ids", () => {
    const prev: Snapshot = {
      r: node("root", null, 0),
      a: node("A", "r", 1),
      b: node("B", "r", 2),
      c: node("C", "r", 3),
    };
    const next: Snapshot = {
      r: node("root", null, 0),
      a: node("A2", "r", 1), // text changed
      b: node("B", "a", 1), // moved under A
      d: node("D", "r", 4), // new
      // c deleted
    };
    expect(diffSnapshots(prev, next)).toEqual({ added: ["d"], updated: ["a"], moved: ["b"], deleted: ["c"] });
  });

  it("treats a note change as an update and a reorder as a move", () => {
    const prev: Snapshot = { r: node("r", null, 0), a: node("A", "r", 1), b: node("B", "r", 2) };
    const next: Snapshot = { r: node("r", null, 0), a: node("A", "r", 3, "memo"), b: node("B", "r", 2) };
    expect(diffSnapshots(prev, next)).toEqual({ added: [], updated: ["a"], moved: ["a"], deleted: [] });
  });

  it("reports only the top node of a moved subtree", () => {
    const prev: Snapshot = {
      r: node("r", null, 0),
      a: node("A", "r", 1),
      a1: node("A1", "a", 1),
      a2: node("A2", "a1", 1),
      b: node("B", "r", 2),
    };
    const next: Snapshot = { ...prev, a: node("A", "b", 1) };
    expect(diffSnapshots(prev, next)).toEqual({ added: [], updated: [], moved: ["a"], deleted: [] });
  });

  it("reports only the top node of a deleted subtree", () => {
    const prev: Snapshot = {
      r: node("r", null, 0),
      a: node("A", "r", 1),
      a1: node("A1", "a", 1),
      a2: node("A2", "a1", 1),
    };
    const next: Snapshot = { r: node("r", null, 0) };
    expect(diffSnapshots(prev, next).deleted).toEqual(["a"]);
  });

  it("empty diff for identical snapshots", () => {
    const s: Snapshot = { r: node("r", null, 0), a: node("A", "r", 1) };
    expect(diffSnapshots(s, { ...s })).toEqual({ added: [], updated: [], moved: [], deleted: [] });
  });
});

describe("snapshotOf / flattenTree", () => {
  it("covers reachable nodes in pre-order with depth", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "root");
    const a = addChild(doc, root, "A");
    const a1 = addChild(doc, a, "A1");
    const b = addChild(doc, root, "B");
    const flat = flattenTree(doc);
    expect(flat.map((n) => [n.id, n.depth])).toEqual([
      [root, 0],
      [a, 1],
      [a1, 2],
      [b, 1],
    ]);
    const snap = snapshotOf(doc);
    expect(Object.keys(snap).sort()).toEqual([root, a, a1, b].sort());
    expect(snap[a1]).toEqual({ text: "A1", note: "", parentId: a, order: 1 });
  });
});

describe("parseBranchOutline", () => {
  it("parses three levels", () => {
    expect(parseBranchOutline("- A\n  - A1\n    - A1a\n- B")).toEqual([
      { depth: 0, text: "A" },
      { depth: 1, text: "A1" },
      { depth: 2, text: "A1a" },
      { depth: 0, text: "B" },
    ]);
  });

  it("normalises a uniformly indented outline and clamps skipped levels", () => {
    expect(parseBranchOutline("  - A\n        - deep")).toEqual([
      { depth: 0, text: "A" },
      { depth: 1, text: "deep" },
    ]);
  });

  it(`refuses more than ${MAX_BRANCHES} branches`, () => {
    const outline = Array.from({ length: MAX_BRANCHES + 1 }, (_, i) => `- b${i}`).join("\n");
    expect(() => parseBranchOutline(outline)).toThrow(/500/);
    const ok = Array.from({ length: MAX_BRANCHES }, (_, i) => `- b${i}`).join("\n");
    expect(parseBranchOutline(ok)).toHaveLength(MAX_BRANCHES);
  });

  it("refuses an empty or malformed outline with a Korean message", () => {
    expect(() => parseBranchOutline("   \n")).toThrow(/개요/);
    expect(() => parseBranchOutline("A without dash")).toThrow(/개요/);
  });
});

describe("doc operations", () => {
  const setup = () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "root");
    const a = addChild(doc, root, "A");
    const a1 = addChild(doc, a, "A1");
    const b = addChild(doc, root, "B");
    return { doc, root, a, a1, b };
  };

  it("addOutline builds the nested branches under the parent", () => {
    const { doc, b } = setup();
    const created = addOutline(doc, b, parseBranchOutline("- X\n  - X1\n- Y"));
    expect(created.map((c) => c.text)).toEqual(["X", "X1", "Y"]);
    const tree = getTree(doc);
    const bNode = tree.children.find((c) => c.id === b)!;
    expect(bNode.children.map((c) => c.text)).toEqual(["X", "Y"]);
    expect(bNode.children[0].children.map((c) => c.text)).toEqual(["X1"]);
  });

  it("addOutline refuses an unknown parent without writing", () => {
    const { doc } = setup();
    const before = Y.encodeStateVector(doc);
    expect(() => addOutline(doc, "nope", parseBranchOutline("- X"))).toThrow(/가지를 찾을 수 없/);
    expect(Y.encodeStateVector(doc)).toEqual(before);
  });

  it("applyMove refuses a cycle and the root; moves otherwise", () => {
    const { doc, root, a, a1, b } = setup();
    expect(() => applyMove(doc, a, a1)).toThrow(/하위/);
    expect(() => applyMove(doc, root, b)).toThrow(/제목/);
    applyMove(doc, a, b, 0);
    expect(getTree(doc).children.find((c) => c.id === b)!.children[0].id).toBe(a);
  });

  it("applyUpdate and applyDelete validate the id", () => {
    const { doc, root, a } = setup();
    expect(() => applyUpdate(doc, "nope", { text: "x" })).toThrow(/가지를 찾을 수 없/);
    applyUpdate(doc, a, { text: "A!", note: "n" });
    expect(snapshotOf(doc)[a]).toMatchObject({ text: "A!", note: "n" });
    expect(() => applyDelete(doc, root)).toThrow(/제목/);
    applyDelete(doc, a);
    expect(Object.values(snapshotOf(doc)).map((n) => n.text)).toEqual(["root", "B"]);
  });

  it("ignores nodes that are not reachable from the root", () => {
    const { doc, a } = setup();
    // make an orphan: a node whose parent does not exist
    const orphan = addChild(doc, a, "orphan");
    (doc.getMap("nodes") as Y.Map<Y.Map<unknown>>).get(orphan)!.set("parentId", "ghost");
    expect(snapshotOf(doc)[orphan]).toBeUndefined();
    expect(() => applyUpdate(doc, orphan, { text: "x" })).toThrow(/가지를 찾을 수 없/);
  });
});

describe("map size cap and expectedText", () => {
  it(`addOutline refuses to grow a map beyond ${MAX_MAP_NODES} nodes without writing`, () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "root");
    doc.transact(() => {
      for (let i = 1; i < MAX_MAP_NODES - 2; i++) addChildWithOrder(doc, root, `n${i}`, i);
    }); // MAX_MAP_NODES - 2 nodes including the root
    const before = Y.encodeStateVector(doc);
    expect(() => addOutline(doc, root, parseBranchOutline("- a\n- b\n- c"))).toThrow(/5000/);
    expect(Y.encodeStateVector(doc)).toEqual(before);
    addOutline(doc, root, parseBranchOutline("- a\n- b"));
    expect((doc.getMap("nodes") as Y.Map<unknown>).size).toBe(MAX_MAP_NODES);
  });

  it("applyUpdate refuses when expectedText no longer matches", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "root");
    const a = addChild(doc, root, "사람이 고친 글");
    expect(() => applyUpdate(doc, a, { text: "새 글", expectedText: "예전 글" })).toThrow(/바뀌었/);
    expect(snapshotOf(doc)[a].text).toBe("사람이 고친 글");
    applyUpdate(doc, a, { text: "새 글", expectedText: "사람이 고친 글" });
    expect(snapshotOf(doc)[a].text).toBe("새 글");
  });
});

describe("addOutline ordering", () => {
  it("appends after the parent's existing children and keeps outline order below", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "root");
    addChild(doc, root, "A");
    addChild(doc, root, "B");
    addOutline(doc, root, parseBranchOutline(["- C", "  - C1", "  - C2", "- D"].join(String.fromCharCode(10))));
    const tree = getTree(doc);
    expect(tree.children.map((c) => c.text)).toEqual(["A", "B", "C", "D"]);
    expect(tree.children[2].children.map((c) => c.text)).toEqual(["C1", "C2"]);
  });
});

describe("addOutline depth cap", () => {
  const chain = (n: number) => Array.from({ length: n }, (_, i) => ({ depth: i, text: `d${i}` }));

  it("refuses an outline whose deepest new node would exceed depth 200", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "r");
    const before = doc.getMap("nodes").size;
    expect(() => addOutline(doc, root, chain(201))).toThrow(/200/);
    expect(doc.getMap("nodes").size).toBe(before);
    expect(() => addOutline(doc, root, chain(200))).not.toThrow();
  });

  it("counts the depth of the live parent", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "r");
    const deep = addOutline(doc, root, chain(150)).at(-1)!; // depth 150
    expect(() => addOutline(doc, deep.id, chain(51))).toThrow(/200/);
    expect(() => addOutline(doc, deep.id, chain(50))).not.toThrow();
  });
});
