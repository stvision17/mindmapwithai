import { describe, it, expect } from "vitest";
import * as Y from "yjs";
import { fromOutline, toOutline } from "@/lib/mindmap/outline";
import { TEMPLATES, type TemplateKey } from "@/lib/mindmap/templates";
import { getTree, type TreeNode } from "@/lib/mindmap/doc";

const count = (t: TreeNode): number => 1 + t.children.reduce((s, c) => s + count(c), 0);

describe("outline", () => {
  it("round trip", () => {
    const input = [
      "- 우리 프로젝트",
      "  - 기획",
      "    - 요구사항 정리",
      "    - 일정 수립",
      "  - 개발",
      "    - 프런트엔드",
      "      - 마인드맵 편집기",
      "  - 출시",
    ].join("\n");
    const doc = new Y.Doc();
    fromOutline(doc, input);
    expect(toOutline(doc)).toBe(input);
  });

  it("returns rootId and builds tree", () => {
    const doc = new Y.Doc();
    const id = fromOutline(doc, "- A\n  - B\n  - C");
    const t = getTree(doc);
    expect(t.id).toBe(id);
    expect(t.children.map((c) => c.text)).toEqual(["B", "C"]);
  });

  it("writes the root layout only when asked", () => {
    const a = new Y.Doc();
    fromOutline(a, "- A\n  - B", { layout: "right" });
    expect(getTree(a).layout).toBe("right");
    expect(getTree(a).children[0].layout).toBeNull();
    const b = new Y.Doc();
    fromOutline(b, "- A");
    expect(getTree(b).layout).toBeNull();
  });

  it("rejects empty or multi-root outlines", () => {
    expect(() => fromOutline(new Y.Doc(), "")).toThrowError(
      expect.objectContaining({ code: "VALIDATION" }),
    );
    expect(() => fromOutline(new Y.Doc(), "- A\n- B")).toThrowError(
      expect.objectContaining({ code: "VALIDATION" }),
    );
  });

  it.each(Object.keys(TEMPLATES))("template %s parses", (k) => {
    const { outline, label } = TEMPLATES[k as TemplateKey];
    expect(label.length).toBeGreaterThan(0);
    const doc = new Y.Doc();
    fromOutline(doc, outline);
    const t = getTree(doc);
    expect(count(t)).toBe(outline.split("\n").filter((l) => l.trim()).length);
    if (k !== "blank") expect(count(t)).toBeGreaterThan(5);
  });

  it("template labels", () => {
    expect(Object.values(TEMPLATES).map((t) => t.label)).toEqual([
      "빈 맵",
      "브레인스토밍",
      "일정 정리",
      "기능 정리",
      "문서 개요",
      "키즈",
    ]);
  });
});
