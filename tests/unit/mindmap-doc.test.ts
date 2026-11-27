import { describe, it, expect } from "vitest";
import * as Y from "yjs";
import {
  initDoc,
  addChild,
  addSibling,
  deleteSubtree,
  moveNode,
  updateNode,
  getTree,
} from "@/lib/mindmap/doc";

function sync(a: Y.Doc, b: Y.Doc) {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
}

function pair() {
  const a = new Y.Doc();
  const rootId = initDoc(a, "root");
  const b = new Y.Doc();
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  return { a, b, rootId };
}

const ids = (t: ReturnType<typeof getTree>): string[] => [t.id, ...t.children.flatMap(ids)];

describe("mindmap doc", () => {
  it("addChild then getTree has child under root", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "R");
    const c = addChild(doc, root, "child");
    const tree = getTree(doc);
    expect(tree.id).toBe(root);
    expect(tree.parentId).toBeNull();
    expect(tree.children.map((n) => n.id)).toEqual([c]);
    expect(tree.children[0].text).toBe("child");
    expect(tree.children[0].checked).toBeNull();
  });

  it("addSibling places right after node", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "R");
    const a = addChild(doc, root, "a");
    const b = addChild(doc, root, "b");
    const s = addSibling(doc, a, "s");
    expect(getTree(doc).children.map((n) => n.id)).toEqual([a, s, b]);
    const s2 = addSibling(doc, b, "s2");
    expect(getTree(doc).children.map((n) => n.id)).toEqual([a, s, b, s2]);
  });

  it("addSibling on root throws ROOT_NODE", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "R");
    expect(() => addSibling(doc, root)).toThrowError(expect.objectContaining({ code: "ROOT_NODE" }));
  });

  it("deleteSubtree removes descendants", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "R");
    const a = addChild(doc, root, "a");
    const a1 = addChild(doc, a, "a1");
    const b = addChild(doc, root, "b");
    deleteSubtree(doc, a);
    expect(ids(getTree(doc))).toEqual([root, b]);
    expect(doc.getMap("nodes").has(a1)).toBe(false);
  });

  it("deleting root throws ROOT_NODE", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "R");
    expect(() => deleteSubtree(doc, root)).toThrowError(expect.objectContaining({ code: "ROOT_NODE" }));
  });

  it("moveNode into own descendant throws CYCLE", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "R");
    const a = addChild(doc, root, "a");
    const a1 = addChild(doc, a, "a1");
    expect(() => moveNode(doc, a, a1, 0)).toThrowError(expect.objectContaining({ code: "CYCLE" }));
    expect(() => moveNode(doc, a, a, 0)).toThrowError(expect.objectContaining({ code: "CYCLE" }));
  });

  it("moveNode reorders and reparents", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "R");
    const a = addChild(doc, root, "a");
    const b = addChild(doc, root, "b");
    const c = addChild(doc, root, "c");
    moveNode(doc, c, root, 0);
    expect(getTree(doc).children.map((n) => n.id)).toEqual([c, a, b]);
    moveNode(doc, c, a, 0);
    const t = getTree(doc);
    expect(t.children.map((n) => n.id)).toEqual([a, b]);
    expect(t.children[0].children.map((n) => n.id)).toEqual([c]);
  });

  it("updateNode patches fields", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "R");
    updateNode(doc, root, { text: "X", color: "#f00", checked: false, collapsed: true });
    const t = getTree(doc);
    expect(t.text).toBe("X");
    expect(t.color).toBe("#f00");
    expect(t.checked).toBe(false);
    expect(t.collapsed).toBe(true);
  });

  it("concurrent delete and add converge", () => {
    const { a, b, rootId } = pair();
    const x = addChild(a, rootId, "X");
    sync(a, b);
    deleteSubtree(a, x);
    const y = addChild(b, x, "Y");
    sync(a, b);
    const ta = getTree(a);
    const tb = getTree(b);
    expect(ta).toEqual(tb);
    expect(ids(ta)).not.toContain(y);
  });

  it("concurrent cross reparent does not loop", () => {
    const { a, b, rootId } = pair();
    const x = addChild(a, rootId, "X");
    const y = addChild(a, rootId, "Y");
    sync(a, b);
    moveNode(a, x, y, 0);
    moveNode(b, y, x, 0);
    sync(a, b);
    const t0 = Date.now();
    const ta = getTree(a);
    const tb = getTree(b);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(ta).toEqual(tb);
  });
});
