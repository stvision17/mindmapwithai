import { describe, it, expect, vi } from "vitest";
import * as Y from "yjs";
import {
  initDoc,
  addChild,
  addSibling,
  deleteSubtree,
  deleteNodes,
  moveNode,
  updateNode,
  getTree,
  markAi,
  clearFlag,
  AI_MARK,
  FLAG_KEY,
  SPAN_KEY,
} from "@/lib/mindmap/doc";
import { toOutline } from "@/lib/mindmap/outline";
import { cleanPath } from "@/lib/mindmap/links";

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

  it("deleteNodes removes several subtrees in one transaction, skipping the root and covered nodes", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "R");
    const a = addChild(doc, root, "a");
    const a1 = addChild(doc, a, "a1");
    const a1x = addChild(doc, a1, "a1x");
    const b = addChild(doc, root, "b");
    const c = addChild(doc, root, "c");
    const um = new Y.UndoManager(doc.getMap("nodes"));
    let txns = 0;
    const count = () => txns++;
    doc.on("afterTransaction", count);
    const tops = deleteNodes(doc, [a1x, root, a, b, "missing", a]);
    doc.off("afterTransaction", count);
    expect(txns).toBe(1);
    expect([...tops].sort()).toEqual([a, b].sort());
    expect(ids(getTree(doc))).toEqual([root, c]);
    expect(doc.getMap("nodes").has(a1)).toBe(false);
    expect(doc.getMap("nodes").has(a1x)).toBe(false);
    expect(um.undoStack.length).toBe(1);
    um.undo();
    expect(ids(getTree(doc)).sort()).toEqual([root, a, a1, a1x, b, c].sort());
  });

  it("deleteNodes with only the root (or nothing) changes nothing", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "R");
    const a = addChild(doc, root, "a");
    let txns = 0;
    doc.on("afterTransaction", () => txns++);
    expect(deleteNodes(doc, [root])).toEqual([]);
    expect(deleteNodes(doc, [])).toEqual([]);
    expect(txns).toBe(0);
    expect(ids(getTree(doc))).toEqual([root, a]);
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

  it("generates unique ids without crypto.randomUUID (insecure context)", () => {
    const real = globalThis.crypto;
    vi.stubGlobal("crypto", { getRandomValues: real.getRandomValues.bind(real) });
    try {
      const doc = new Y.Doc();
      const root = initDoc(doc, "R");
      const got = new Set([root]);
      for (let i = 0; i < 50; i++) got.add(addChild(doc, root));
      expect(got.size).toBe(51);
      expect([...got][1]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("tolerates malformed fields deterministically", () => {
    const { a, b, rootId } = pair();
    const x = addChild(a, rootId, "x");
    const y = addChild(a, rootId, "y");
    sync(a, b);
    const nodes = a.getMap("nodes") as Y.Map<Y.Map<unknown>>;
    nodes.get(x)!.set("order", NaN);
    nodes.get(y)!.set("order", "abc");
    nodes.get(y)!.set("text", 42);
    nodes.get(x)!.set("id", rootId); // forged id
    sync(a, b);
    const ta = getTree(a);
    expect(ta).toEqual(getTree(b));
    expect(ta.children.map((c) => c.id).sort()).toEqual([x, y].sort());
    expect(ta.children.every((c) => c.order === 0)).toBe(true);
    expect(ta.children.find((c) => c.id === y)!.text).toBe("");
    expect(() => toOutline(a)).not.toThrow();
  });
});

describe("pc path field", () => {
  const rawNode = (doc: Y.Doc, id: string) => (doc.getMap("nodes") as Y.Map<Y.Map<unknown>>).get(id)!;

  it("new nodes carry no path key and read it as null; updateNode sets it; bad values read as null", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "R");
    const c = addChild(doc, root, "c");
    expect(rawNode(doc, c).has("path")).toBe(false);
    expect(getTree(doc).children[0].path).toBeNull();
    updateNode(doc, c, { path: "\\\\NAS\\영업" });
    expect(getTree(doc).children[0].path).toBe("\\\\NAS\\영업");
    rawNode(doc, c).set("path", "  a\nb  ");
    expect(getTree(doc).children[0].path).toBe("a b");
    rawNode(doc, c).set("path", "   ");
    expect(getTree(doc).children[0].path).toBeNull();
    rawNode(doc, c).set("path", 42);
    expect(getTree(doc).children[0].path).toBeNull();
  });

  it("cleanPath trims, joins lines, caps at 500 and empties to null", () => {
    expect(cleanPath("  D:\\자료\r\n2026 ")).toBe("D:\\자료 2026");
    expect(cleanPath("   \n ")).toBeNull();
    expect(cleanPath("x".repeat(600))).toHaveLength(500);
  });
});

describe("edit stamps and layout fields", () => {
  const rawNode = (doc: Y.Doc, id: string) => (doc.getMap("nodes") as Y.Map<Y.Map<unknown>>).get(id)!;

  it("new nodes carry no stamp or layout keys; readNode reads them as null", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "R");
    const c = addChild(doc, root, "c");
    for (const k of ["editedBy", "editedKind", "editedAt", "layout", AI_MARK]) expect(rawNode(doc, c).has(k)).toBe(false);
    expect(rawNode(doc, root).has("layout")).toBe(false);
    expect(getTree(doc).children[0]).toMatchObject({ editedBy: null, editedKind: null, editedAt: null, layout: null });
  });

  it("initDoc writes the root layout when asked", () => {
    const doc = new Y.Doc();
    initDoc(doc, "R", { layout: "right" });
    expect(getTree(doc).layout).toBe("right");
  });

  it("readNode tolerates bad stamp/layout values", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "R");
    const c = addChild(doc, root, "c");
    const good = addChild(doc, root, "g");
    const m = rawNode(doc, c);
    m.set("editedBy", 42);
    m.set("editedKind", "robot");
    m.set("editedAt", "yesterday");
    m.set("layout", "spiral");
    const g = rawNode(doc, good);
    g.set("editedBy", "u1");
    g.set("editedKind", "ai");
    g.set("editedAt", 1234);
    g.set("layout", "fishbone");
    const nan = addChild(doc, root, "n");
    rawNode(doc, nan).set("editedAt", Number.NaN);
    const [bad, ok, n] = getTree(doc).children;
    expect(bad).toMatchObject({ editedBy: null, editedKind: null, editedAt: null, layout: null });
    expect(ok).toMatchObject({ editedBy: "u1", editedKind: "ai", editedAt: 1234, layout: "fishbone" });
    expect(n.editedAt).toBeNull();
  });

  it("markAi sets the transient mark and ignores a missing node", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "R");
    markAi(doc, root);
    expect(rawNode(doc, root).get(AI_MARK)).toBe(true);
    expect(() => markAi(doc, "missing")).not.toThrow();
  });
});

describe("meeting node keys", () => {
  it("updateNode ignores flag and meetingSpan in its patch", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "root");
    const id = addChild(doc, root, "a");
    // a type error too (covered by typecheck); asserted here at runtime
    const patch = { text: "b", flag: { reason: "x" }, meetingSpan: { startMs: 0, endMs: 1 } } as unknown as Parameters<typeof updateNode>[2];
    updateNode(doc, id, patch);
    const m = (doc.getMap("nodes") as Y.Map<Y.Map<unknown>>).get(id)!;
    expect(m.get("text")).toBe("b");
    expect(m.has(FLAG_KEY)).toBe(false);
    expect(m.has(SPAN_KEY)).toBe(false);
  });

  it("reads flag and meetingSpan defensively", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "root");
    const a = addChild(doc, root, "a");
    const b = addChild(doc, root, "b");
    const nodes = doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
    nodes.get(a)!.set(FLAG_KEY, { reason: "숫자 확인" });
    nodes.get(a)!.set(SPAN_KEY, { startMs: 1000, endMs: 2500 });
    nodes.get(b)!.set(FLAG_KEY, { reason: 3 });
    nodes.get(b)!.set(SPAN_KEY, { startMs: "0", endMs: 1 });
    const [ta, tb] = getTree(doc).children;
    expect(ta.flag).toEqual({ reason: "숫자 확인" });
    expect(ta.meetingSpan).toEqual({ startMs: 1000, endMs: 2500 });
    expect(tb.flag).toBeNull();
    expect(tb.meetingSpan).toBeNull();
    expect(getTree(doc).flag).toBeNull();
  });

  it("clearFlag (「확인함」) deletes the flag key, never sets it to null, and writes nothing without a flag", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "root");
    const a = addChild(doc, root, "a");
    const m = (doc.getMap("nodes") as Y.Map<Y.Map<unknown>>).get(a)!;
    m.set(FLAG_KEY, { reason: "숫자 확인" });
    m.set("note", "메모");
    clearFlag(doc, a);
    expect(m.has(FLAG_KEY)).toBe(false);
    expect([...m.keys()]).not.toContain(FLAG_KEY);
    expect(m.get("note")).toBe("메모");
    let writes = 0;
    doc.on("update", () => writes++);
    clearFlag(doc, a);
    expect(writes).toBe(0);
  });
});
