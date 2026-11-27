import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { fromOutline, parseOutline, toOutline } from "@/lib/mindmap/outline";
import { getTree, updateNode } from "@/lib/mindmap/doc";
import { applyExpand, applyOrganize } from "@/lib/mindmap/aiApply";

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

  it("applyOrganize rebuilds the branch and keeps existing nodes (with their decorations)", () => {
    const doc = docOf("- 여행\n  - 준비물\n    - 여권\n    - 충전기\n    - 지갑\n  - 숙소");
    const prep = getTree(doc).children[0];
    const passport = prep.children[0];
    updateNode(doc, passport.id, { color: "c3", note: "유효기간 확인" });
    applyOrganize(doc, prep.id, "- 준비물\n  - 서류\n    - 여권\n  - 물건\n    - 충전기\n    - 지갑");
    expect(toOutline(doc)).toBe("- 여행\n  - 준비물\n    - 서류\n      - 여권\n    - 물건\n      - 충전기\n      - 지갑\n  - 숙소");
    const moved = getTree(doc).children[0].children[0].children[0];
    expect(moved.id).toBe(passport.id);
    expect(moved.color).toBe("c3");
    expect(moved.note).toBe("유효기간 확인");
  });

  it("applyOrganize can lift a grandchild above its old parent", () => {
    const doc = docOf("- r\n  - b\n    - a\n      - x");
    const b = getTree(doc).children[0];
    applyOrganize(doc, b.id, "- b\n  - x\n    - a");
    expect(toOutline(doc)).toBe("- r\n  - b\n    - x\n      - a");
  });
});
