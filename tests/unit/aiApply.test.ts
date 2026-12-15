import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { findInTree, fromOutline, parseOutline, toOutline } from "@/lib/mindmap/outline";
import { addChild, deleteSubtree, getTree, moveNode, updateNode, type TreeNode } from "@/lib/mindmap/doc";
import { applyExpand, applyOrganize, applyReduce, applySplit, withOriginal } from "@/lib/mindmap/aiApply";

function docOf(outline: string) {
  const doc = new Y.Doc();
  fromOutline(doc, outline);
  return doc;
}

describe("AI apply helpers", () => {
  it("parseOutline reads depth and text", () => {
    expect(parseOutline("- a\n  - b\n    - c\n  - d")).toEqual([
      { depth: 0, text: "a" },
      { depth: 1, text: "b" },
      { depth: 2, text: "c" },
      { depth: 1, text: "d" },
    ]);
  });

  it("applyExpand adds the ideas as children in order", () => {
    const doc = docOf("- 여행\n  - 준비물");
    const prep = getTree(doc).children[0];
    applyExpand(doc, prep.id, ["여권", "지갑"]);
    expect(toOutline(doc)).toBe("- 여행\n  - 준비물\n    - 여권\n    - 지갑");
  });

  /** id of the node reached by following child indexes from the root. */
  const at = (doc: Y.Doc, ...path: number[]) => path.reduce<TreeNode>((n, i) => n.children[i], getTree(doc));

  it("applyOrganize rebuilds the branch by id and keeps decorations (same node ids)", () => {
    const doc = docOf("- 여행\n  - 준비물\n    - 여권\n    - 충전기\n    - 지갑\n  - 숙소");
    const prep = at(doc, 0);
    const [passport, charger, wallet] = prep.children.map((c) => c.id);
    updateNode(doc, passport, { color: "c3", note: "유효기간 확인", emoji: "🛂" });
    applyOrganize(doc, prep.id, [
      { depth: 0, text: "서류" },
      { depth: 1, text: "여권", id: passport },
      { depth: 0, text: "물건" },
      { depth: 1, text: "충전기", id: charger },
      { depth: 1, text: "지갑", id: wallet },
    ]);
    expect(toOutline(doc)).toBe("- 여행\n  - 준비물\n    - 서류\n      - 여권\n    - 물건\n      - 충전기\n      - 지갑\n  - 숙소");
    const moved = at(doc, 0, 0, 0);
    expect(moved).toMatchObject({ id: passport, color: "c3", note: "유효기간 확인", emoji: "🛂" });
    expect(at(doc, 0, 1, 0).id).toBe(charger);
    expect(at(doc, 0, 1, 1).id).toBe(wallet);
  });

  it("applyOrganize does not match by text: two nodes with the same text keep their own ids", () => {
    const doc = docOf("- r\n  - b\n    - 같음\n    - 같음");
    const [x, y] = at(doc, 0).children.map((c) => c.id);
    updateNode(doc, y, { color: "c1" });
    applyOrganize(doc, at(doc, 0).id, [{ depth: 0, text: "같음", id: y }, { depth: 0, text: "같음", id: x }]);
    expect(at(doc, 0, 0)).toMatchObject({ id: y, color: "c1" });
    expect(at(doc, 0, 1).id).toBe(x);
  });

  it("applyOrganize writes a shortened label and keeps the old one in the note", () => {
    const doc = docOf("- r\n  - b\n    - 아주 길고 쓸데없이 장황한 이름\n    - 메모 있는 긴 이름입니다");
    const b = at(doc, 0);
    const [long, noted] = b.children.map((c) => c.id);
    updateNode(doc, noted, { note: "기존 메모" });
    applyOrganize(doc, b.id, [
      { depth: 0, text: "짧은 이름", id: long, from: "아주 길고 쓸데없이 장황한 이름" },
      { depth: 0, text: "긴 이름", id: noted, from: "메모 있는 긴 이름입니다" },
    ]);
    expect(at(doc, 0, 0)).toMatchObject({ id: long, text: "짧은 이름", note: "원문: 아주 길고 쓸데없이 장황한 이름" });
    expect(at(doc, 0, 1)).toMatchObject({ id: noted, text: "긴 이름", note: "기존 메모\n원문: 메모 있는 긴 이름입니다" });
    expect(withOriginal("", "x")).toBe("원문: x");
  });

  it("applyOrganize leaves a label alone when a collaborator changed it meanwhile", () => {
    const doc = docOf("- r\n  - b\n    - 원래 긴 이름입니다");
    const b = at(doc, 0);
    const n = b.children[0].id;
    updateNode(doc, n, { text: "동료가 고친 이름" });
    applyOrganize(doc, b.id, [{ depth: 0, text: "짧게", id: n, from: "원래 긴 이름입니다" }]);
    expect(at(doc, 0, 0)).toMatchObject({ id: n, text: "동료가 고친 이름", note: "" });
  });

  it("applyOrganize creates group labels as new nodes", () => {
    const doc = docOf("- r\n  - b\n    - x");
    const b = at(doc, 0);
    const before = new Set(Object.keys(doc.getMap("nodes").toJSON()));
    applyOrganize(doc, b.id, [{ depth: 0, text: "묶음" }, { depth: 1, text: "x", id: b.children[0].id }]);
    const group = at(doc, 0, 0);
    expect(group.text).toBe("묶음");
    expect(before.has(group.id)).toBe(false);
    expect(group.children.map((c) => c.id)).toEqual([b.children[0].id]);
  });

  it("applyOrganize can lift a grandchild above its old parent", () => {
    const doc = docOf("- r\n  - b\n    - a\n      - x");
    const b = at(doc, 0);
    const a = b.children[0];
    applyOrganize(doc, b.id, [{ depth: 0, text: "x", id: a.children[0].id }, { depth: 1, text: "a", id: a.id }]);
    expect(toOutline(doc)).toBe("- r\n  - b\n    - x\n      - a");
  });

  it("applyOrganize skips a vanished node or one moved out of the branch; its children go to its parent", () => {
    const doc = docOf("- r\n  - b\n    - a\n    - gone\n    - away\n    - c\n  - other");
    const b = at(doc, 0);
    const [a, gone, away, c] = b.children.map((n) => n.id);
    const other = at(doc, 1).id;
    deleteSubtree(doc, gone); // a collaborator deleted it after the AI answered
    moveNode(doc, away, other, 0); // … and moved this one elsewhere
    applyOrganize(doc, b.id, [
      { depth: 0, text: "묶음" },
      { depth: 1, text: "gone", id: gone },
      { depth: 2, text: "c", id: c }, // child of the vanished item → goes under 묶음
      { depth: 1, text: "away", id: away },
      { depth: 0, text: "a", id: a },
    ]);
    expect(toOutline(doc)).toBe("- r\n  - b\n    - 묶음\n      - c\n    - a\n  - other\n    - away");
  });

  it("applyOrganize keeps a child a collaborator added that the AI never saw", () => {
    const doc = docOf("- r\n  - b\n    - a\n      - a1\n    - c");
    const b = at(doc, 0);
    const [a, c] = b.children.map((n) => n.id);
    const a1 = b.children[0].children[0].id;
    const fresh = addChild(doc, a, "새로 추가"); // unseen by the AI
    const freshTop = addChild(doc, b.id, "위에 추가"); // unseen, directly under the branch
    applyOrganize(doc, b.id, [{ depth: 0, text: "c", id: c }, { depth: 1, text: "a", id: a }, { depth: 2, text: "a1", id: a1 }]);
    const tree = at(doc, 0);
    expect(tree.children.map((n) => n.id)).toContain(freshTop);
    const cNode = tree.children.find((n) => n.id === c)!;
    expect(cNode.children[0].id).toBe(a);
    expect(cNode.children[0].children.map((n) => n.id).sort()).toEqual([a1, fresh].sort());
  });

  it("applyOrganize is one undo step", () => {
    const doc = docOf("- r\n  - b\n    - 아주 길고 쓸데없이 장황한 이름\n    - y");
    const b = at(doc, 0);
    const [x, y] = b.children.map((n) => n.id);
    const before = toOutline(doc);
    const LOCAL = Symbol("local");
    const um = new Y.UndoManager(doc.getMap("nodes"), { trackedOrigins: new Set([LOCAL]), captureTimeout: 0 });
    doc.transact(() => {
      applyOrganize(doc, b.id, [{ depth: 0, text: "묶음" }, { depth: 1, text: "짧게", id: x, from: "아주 길고 쓸데없이 장황한 이름" }, { depth: 1, text: "y", id: y }]);
    }, LOCAL);
    expect(toOutline(doc)).not.toBe(before);
    expect(um.undoStack.length).toBe(1);
    um.undo();
    expect(toOutline(doc)).toBe(before);
    expect(at(doc, 0, 0).note).toBe("");
  });

  describe("applyReduce", () => {
    it("merges into the first node: survivor keeps its id, gets the text and a 통합 note; the others are gone", () => {
      const doc = docOf("- r\n  - b\n    - 사과\n    - 능금\n    - 배");
      const b = at(doc, 0);
      const [apple, neung, pear] = b.children.map((n) => n.id);
      updateNode(doc, apple, { color: "c2" });
      const moves = applyReduce(doc, b.id, [
        { depth: 0, text: "사과류", ids: [apple, neung], from: ["사과", "능금"] },
        { depth: 0, text: "배", ids: [pear], from: ["배"] },
      ]);
      expect(toOutline(doc)).toBe("- r\n  - b\n    - 사과류\n    - 배");
      expect(at(doc, 0, 0)).toMatchObject({ id: apple, color: "c2", note: "통합: 사과\n통합: 능금" });
      expect(at(doc, 0, 1).id).toBe(pear);
      expect(moves).toEqual([{ to: apple, from: [neung] }]);
    });

    it("carries merged-away nodes' link, PC path and note into the survivor's note", () => {
      const doc = docOf("- r\n  - b\n    - 가\n    - 나");
      const b = at(doc, 0);
      const [ga, na] = b.children.map((n) => n.id);
      updateNode(doc, ga, { note: "기존 메모" });
      updateNode(doc, na, { link: "https://example.com/na", path: "D:\\자료", note: "나의 메모" });
      applyReduce(doc, b.id, [{ depth: 0, text: "가", ids: [ga, na], from: ["가", "나"] }]);
      expect(toOutline(doc)).toBe("- r\n  - b\n    - 가");
      expect(at(doc, 0, 0).note).toBe("기존 메모\n통합: 나 (https://example.com/na)\n경로: D:\\자료\n나의 메모");
    });

    it("never drops an attachment: the survivor takes the first merged file; a second file keeps its node", () => {
      const F = (n: number) => ({ id: `6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5${n}`, name: `f${n}.pdf`, size: n });
      const doc = docOf("- r\n  - b\n    - 가\n    - 나\n    - 다");
      const b = at(doc, 0);
      const [ga, na, da] = b.children.map((n) => n.id);
      updateNode(doc, na, { file: F(1) });
      updateNode(doc, da, { file: F(2) });
      applyReduce(doc, b.id, [{ depth: 0, text: "가", ids: [ga, na, da], from: ["가", "나", "다"] }]);
      const kids = at(doc, 0).children;
      expect(kids.find((k) => k.id === ga)?.file).toEqual(F(1));
      expect(kids.find((k) => k.id === da)?.file).toEqual(F(2));
      expect(kids.some((k) => k.id === na)).toBe(false);
    });

    it("a renamed survivor with a note keeps that note once, then 통합 lines for itself and the merged node", () => {
      const doc = docOf("- r\n  - b\n    - 사과\n    - 능금");
      const b = at(doc, 0);
      const [apple, neung] = b.children.map((n) => n.id);
      updateNode(doc, apple, { note: "사과 메모", link: "https://example.com/apple" });
      updateNode(doc, neung, { note: "능금 메모", link: "https://example.com/neung" });
      applyReduce(doc, b.id, [{ depth: 0, text: "사과류", ids: [apple, neung], from: ["사과", "능금"] }]);
      expect(at(doc, 0, 0)).toMatchObject({
        id: apple,
        text: "사과류",
        link: "https://example.com/apple",
        note: "사과 메모\n통합: 사과\n통합: 능금 (https://example.com/neung)\n능금 메모",
      });
    });

    it("re-parents a collaborator-added child of a merged-away node to the survivor (never deletes it)", () => {
      const doc = docOf("- r\n  - b\n    - 가\n    - 나\n      - 나1");
      const b = at(doc, 0);
      const [ga, na] = b.children.map((n) => n.id);
      const na1 = b.children[1].children[0].id;
      const fresh = addChild(doc, na, "새로 추가"); // unseen by the AI
      const moves = applyReduce(doc, b.id, [
        { depth: 0, text: "가나", ids: [ga, na], from: ["가", "나"] },
        { depth: 1, text: "나1", ids: [na1], from: ["나1"] },
      ]);
      const survivor = at(doc, 0, 0);
      expect(survivor.id).toBe(ga);
      expect(survivor.children.map((n) => n.id).sort()).toEqual([na1, fresh].sort());
      expect(findInTree(getTree(doc), na)).toBeNull();
      expect(moves).toEqual([{ to: ga, from: [na] }]);
    });

    it("handles a merged-away node inside another merged-away node without losing anything", () => {
      const doc = docOf("- r\n  - b\n    - 가\n    - 나\n      - 다\n      - 라");
      const b = at(doc, 0);
      const [ga, na] = b.children.map((n) => n.id);
      const [da, ra] = b.children[1].children.map((n) => n.id);
      const fresh = addChild(doc, da, "다 아래 새것");
      applyReduce(doc, b.id, [
        { depth: 0, text: "가나", ids: [ga, na], from: ["가", "나"] },
        { depth: 1, text: "라다", ids: [ra, da], from: ["라", "다"] },
      ]);
      expect(toOutline(doc)).toBe("- r\n  - b\n    - 가나\n      - 라다\n        - 다 아래 새것");
      expect(at(doc, 0, 0, 0, 0).id).toBe(fresh);
    });

    it("skips stale ids: a vanished survivor hands over to the next live id; a node moved out of the branch is untouched", () => {
      const doc = docOf("- r\n  - b\n    - 가\n    - 나\n    - 다\n  - 밖");
      const b = at(doc, 0);
      const [ga, na, da] = b.children.map((n) => n.id);
      const out = at(doc, 1).id;
      deleteSubtree(doc, ga); // a collaborator deleted the first ref
      moveNode(doc, da, out, 0); // and moved another one out of the branch
      const moves = applyReduce(doc, b.id, [{ depth: 0, text: "가나다", ids: [ga, na, da], from: ["가", "나", "다"] }]);
      expect(toOutline(doc)).toBe("- r\n  - b\n    - 나\n  - 밖\n    - 다");
      expect(at(doc, 0, 0).id).toBe(na);
      expect(at(doc, 0, 0).note).toBe("");
      expect(moves).toEqual([]);
    });

    it("an item with no live node is skipped; its children go to its parent", () => {
      const doc = docOf("- r\n  - b\n    - 가\n      - 가1");
      const b = at(doc, 0);
      const ga = b.children[0].id;
      const ga1 = b.children[0].children[0].id;
      moveNode(doc, ga1, b.id, 1);
      deleteSubtree(doc, ga);
      applyReduce(doc, b.id, [{ depth: 0, text: "가", ids: [ga], from: ["가"] }, { depth: 1, text: "가1", ids: [ga1], from: ["가1"] }]);
      expect(toOutline(doc)).toBe("- r\n  - b\n    - 가1");
    });

    it("is one undo step that restores the tree with the same ids", () => {
      const doc = docOf("- r\n  - b\n    - 사과\n    - 능금\n      - 홍옥");
      const b = at(doc, 0);
      const [apple, neung] = b.children.map((n) => n.id);
      const hong = b.children[1].children[0].id;
      const before = toOutline(doc);
      const LOCAL = Symbol("local");
      const um = new Y.UndoManager(doc.getMap("nodes"), { trackedOrigins: new Set([LOCAL]), captureTimeout: 0 });
      doc.transact(() => {
        applyReduce(doc, b.id, [
          { depth: 0, text: "사과류", ids: [apple, neung], from: ["사과", "능금"] },
          { depth: 1, text: "홍옥", ids: [hong], from: ["홍옥"] },
        ]);
      }, LOCAL);
      expect(toOutline(doc)).toBe("- r\n  - b\n    - 사과류\n      - 홍옥");
      expect(um.undoStack.length).toBe(1);
      um.undo();
      expect(toOutline(doc)).toBe(before);
      expect(at(doc, 0, 1).id).toBe(neung);
      expect(at(doc, 0, 1, 0).id).toBe(hong);
      expect(at(doc, 0, 0).note).toBe("");
    });
  });
});

describe("AI apply marks the nodes it writes (aiMark)", () => {
  const marked = (doc: Y.Doc) =>
    new Set(
      [...(doc.getMap("nodes") as Y.Map<Y.Map<unknown>>).entries()].filter(([, m]) => m.get("aiMark") === true).map(([id]) => id),
    );
  const at = (doc: Y.Doc, ...path: number[]) => path.reduce<TreeNode>((n, i) => n.children[i], getTree(doc));

  it("applyExpand marks each new node, not the parent", () => {
    const doc = docOf("- r\n  - p");
    const p = at(doc, 0).id;
    const ids = applyExpand(doc, p, ["a", "b"]);
    expect(marked(doc)).toEqual(new Set(ids));
  });

  it("applyOrganize marks relabelled and new nodes only; re-grouped, skipped and unseen nodes stay unmarked", () => {
    const doc = docOf("- r\n  - b\n    - x\n    - 아주 긴 이름\n    - z");
    const b = at(doc, 0);
    const [x, y] = b.children.map((c) => c.id);
    applyOrganize(doc, b.id, [
      { depth: 0, text: "group" },
      { depth: 1, text: "x", id: x },
      { depth: 1, text: "긴 이름", id: y, from: "아주 긴 이름" },
      { depth: 0, text: "gone", id: "missing" },
    ]);
    const group = at(doc, 0).children.find((c) => c.text === "group")!.id;
    expect(getTree(doc).children[0].children.find((c) => c.id === group)!.children.map((c) => c.id)).toEqual([x, y]);
    expect(marked(doc)).toEqual(new Set([group, y]));
  });

  it("applyReduce marks merge survivors only, not moved children, plain survivors or the branch", () => {
    const doc = docOf("- r\n  - b\n    - 가\n      - 가1\n    - 나\n      - 나1\n    - 다\n    - 라");
    const b = at(doc, 0);
    const [ga, na, , ra] = b.children.map((c) => c.id);
    const na1 = at(doc, 0, 1, 0).id;
    applyReduce(doc, b.id, [
      { depth: 0, text: "가나", ids: [ga, na], from: ["가", "나"] },
      { depth: 0, text: "라", ids: [ra], from: ["라"] },
    ]);
    expect(marked(doc)).toEqual(new Set([ga]));
    expect(getTree(doc).children[0].children.find((c) => c.id === ga)!.children.map((c) => c.id)).toContain(na1);
  });
});

describe("applySplit (long text → branches)", () => {
  const marked = (doc: Y.Doc) =>
    new Set(
      [...(doc.getMap("nodes") as Y.Map<Y.Map<unknown>>).entries()].filter(([, m]) => m.get("aiMark") === true).map(([id]) => id),
    );
  const LONG = "회의에서 예산을 정했다.\n일정은 다음 주로 미뤘다.";
  const RESULT = {
    title: "회의 결정",
    from: LONG,
    items: [
      { depth: 0, text: "예산" },
      { depth: 1, text: "예산 확정" },
      { depth: 0, text: "일정 연기" },
    ],
  };

  it("adds the items as children in pre-order, writes the title and keeps the text as 원문 in the note", () => {
    const doc = docOf("- r\n  - x");
    const x = getTree(doc).children[0].id;
    updateNode(doc, x, { text: LONG, note: "메모" });
    const ids = applySplit(doc, x, RESULT);
    expect(ids).toHaveLength(3);
    expect(toOutline(doc)).toBe("- r\n  - 회의 결정\n    - 예산\n      - 예산 확정\n    - 일정 연기");
    const node = getTree(doc).children[0];
    expect(node.note).toBe(`메모\n원문: ${LONG}`);
    expect(marked(doc)).toEqual(new Set([x, ...ids]));
  });

  it("keeps the text (and leaves the node unmarked) when a peer changed it, but still adds the children", () => {
    const doc = docOf("- r\n  - 사람이 고친 글");
    const x = getTree(doc).children[0].id;
    const ids = applySplit(doc, x, RESULT);
    const node = getTree(doc).children[0];
    expect(node.text).toBe("사람이 고친 글");
    expect(node.note).toBe("");
    expect(node.children.map((c) => c.text)).toEqual(["예산", "일정 연기"]);
    expect(marked(doc)).toEqual(new Set(ids));
  });

  it("appends after existing children, opens a collapsed node, and does nothing for a vanished node", () => {
    const doc = docOf("- r\n  - x\n    - 있던 것");
    const x = getTree(doc).children[0].id;
    updateNode(doc, x, { text: LONG, collapsed: true });
    applySplit(doc, x, RESULT);
    const node = getTree(doc).children[0];
    expect(node.children.map((c) => c.text)).toEqual(["있던 것", "예산", "일정 연기"]);
    expect(node.collapsed).toBe(false);
    expect(applySplit(doc, "missing", RESULT)).toEqual([]);
  });
});
