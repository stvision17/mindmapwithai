import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { endEditAction, isLongText } from "@/lib/mindmap/editRules";
import { addChild, getTree, initDoc, outdentNode, reorderSibling, updateNode, type TreeNode } from "@/lib/mindmap/doc";

const base = { previous: "", fresh: false, isRoot: false, hasChildren: false };

describe("endEditAction (decision 1: empty node = deleted)", () => {
  it("fresh node ended empty is taken back", () => {
    expect(endEditAction({ ...base, text: "", fresh: true })).toEqual({ kind: "removeFresh" });
    expect(endEditAction({ ...base, text: "   \n", fresh: true })).toEqual({ kind: "removeFresh" });
  });
  it("existing leaf emptied is deleted", () => {
    expect(endEditAction({ ...base, text: "", previous: "글" })).toEqual({ kind: "delete" });
    expect(endEditAction({ ...base, text: "  ", previous: "글" })).toEqual({ kind: "delete" });
  });
  it("existing node with children emptied keeps its text", () => {
    expect(endEditAction({ ...base, text: "", previous: "글", hasChildren: true })).toEqual({ kind: "keep" });
  });
  it("the root is never deleted", () => {
    expect(endEditAction({ ...base, text: "", previous: "주제", isRoot: true })).toEqual({ kind: "keep" });
    expect(endEditAction({ ...base, text: "", previous: "", isRoot: true })).toEqual({ kind: "keep" });
  });
  it("text is written without trailing whitespace; unchanged text writes nothing", () => {
    expect(endEditAction({ ...base, text: "새 글  \n", previous: "글" })).toEqual({ kind: "write", text: "새 글" });
    expect(endEditAction({ ...base, text: "글", previous: "글" })).toEqual({ kind: "keep" });
    expect(endEditAction({ ...base, text: "첫 글", fresh: true })).toEqual({ kind: "write", text: "첫 글" });
  });
});

function map() {
  const doc = new Y.Doc();
  const root = initDoc(doc, "R");
  const [a, b, c, d] = ["a", "b", "c", "d"].map((t) => addChild(doc, root, t));
  return { doc, root, a, b, c, d };
}

function childTexts(doc: Y.Doc, id?: string): string[] {
  const find = (n: TreeNode): TreeNode | undefined => (n.id === id ? n : n.children.map(find).find(Boolean));
  const t = getTree(doc);
  return (id ? find(t)! : t).children.map((n) => n.text);
}

describe("reorderSibling", () => {
  it("swaps with the neighbour and refuses past the ends", () => {
    const { doc, a, d } = map();
    expect(reorderSibling(doc, a, -1)).toBe(false);
    expect(reorderSibling(doc, d, 1)).toBe(false);
    expect(reorderSibling(doc, d, -1)).toBe(true);
    expect(childTexts(doc)).toEqual(["a", "b", "d", "c"]);
    expect(reorderSibling(doc, a, 1)).toBe(true);
    expect(childTexts(doc)).toEqual(["b", "a", "d", "c"]);
  });
  it("a stride of 2 leaves the nodes in between in place (same layout side)", () => {
    const { doc, c } = map();
    expect(reorderSibling(doc, c, -2)).toBe(true);
    expect(childTexts(doc)).toEqual(["c", "b", "a", "d"]);
  });
  it("works when siblings share an order value", () => {
    const { doc, a, b, c, d } = map();
    for (const id of [a, b, c, d]) updateNode(doc, id, { order: 5 });
    const before = childTexts(doc);
    const second = getTree(doc).children[1].id;
    expect(reorderSibling(doc, second, -1)).toBe(true);
    expect(childTexts(doc)).toEqual([before[1], before[0], before[2], before[3]]);
  });
  it("a step of 1 writes the order of the moved node only", () => {
    const { doc, a, b } = map();
    const written: string[] = [];
    const nodes = doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
    const spy = (events: Y.YEvent<Y.AbstractType<unknown>>[]) => {
      for (const e of events) if (e.path.length === 1) written.push(e.path[0] as string);
    };
    nodes.observeDeep(spy);
    expect(reorderSibling(doc, b, 1)).toBe(true);
    expect(reorderSibling(doc, a, 1)).toBe(true);
    nodes.unobserveDeep(spy);
    expect(written).toEqual([b, a]);
    expect(childTexts(doc)).toEqual(["c", "a", "b", "d"]);
  });
  it("is a no-op on the root", () => {
    const { doc, root } = map();
    expect(reorderSibling(doc, root, 1)).toBe(false);
  });
});

describe("outdentNode", () => {
  it("makes the node its parent's next sibling, with its subtree", () => {
    const { doc, a } = map();
    const x = addChild(doc, a, "x");
    addChild(doc, a, "y");
    addChild(doc, x, "x1");
    expect(outdentNode(doc, x)).toBe(true);
    expect(childTexts(doc)).toEqual(["a", "x", "b", "c", "d"]);
    expect(childTexts(doc, a)).toEqual(["y"]);
    expect(childTexts(doc, x)).toEqual(["x1"]);
  });
  it("is a no-op on the root and on level-1 nodes", () => {
    const { doc, root, a } = map();
    expect(outdentNode(doc, root)).toBe(false);
    expect(outdentNode(doc, a)).toBe(false);
    expect(childTexts(doc)).toEqual(["a", "b", "c", "d"]);
  });
});

describe("isLongText (spec 2.6: long text = over 80 characters or a line break)", () => {
  it("80 characters is not long, 81 is", () => {
    expect(isLongText("가".repeat(80))).toBe(false);
    expect(isLongText("가".repeat(81))).toBe(true);
  });
  it("a line break makes even short text long", () => {
    expect(isLongText("첫 줄\n둘째 줄")).toBe(true);
    expect(isLongText("한 줄")).toBe(false);
  });
});
