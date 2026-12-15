import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addChild, getTree, initDoc, STAMPED_KEYS, updateNode } from "@/lib/mindmap/doc";

const nodeOf = (doc: Y.Doc, id: string) => {
  const find = (t: ReturnType<typeof getTree>): ReturnType<typeof getTree> | null =>
    t.id === id ? t : t.children.map(find).find(Boolean) ?? null;
  return find(getTree(doc))!;
};

describe("node file attachment key", () => {
  const ID = "6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f";

  it("is null on new nodes and round-trips", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "루트");
    const id = addChild(doc, root, "가지");
    expect(nodeOf(doc, id).file).toBeNull();
    updateNode(doc, id, { file: { id: ID, name: "견적서.xlsx", size: 1234 } });
    expect(nodeOf(doc, id).file).toEqual({ id: ID, name: "견적서.xlsx", size: 1234 });
    updateNode(doc, id, { file: null });
    expect(nodeOf(doc, id).file).toBeNull();
  });

  it("reads a bad shape as null", () => {
    const doc = new Y.Doc();
    const root = initDoc(doc, "루트");
    const id = addChild(doc, root, "가지");
    const m = (doc.getMap("nodes") as Y.Map<Y.Map<unknown>>).get(id)!;
    for (const bad of ["x", { id: "../etc", name: "a", size: 1 }, { id: ID, name: 3, size: 1 }, { id: ID, name: "a", size: -1 }, { id: ID, name: "a" }]) {
      m.set("file", bad);
      expect(nodeOf(doc, id).file).toBeNull();
    }
  });

  it("a person's attachment counts as a stamped change", () => {
    expect(STAMPED_KEYS).toContain("file");
  });
});
