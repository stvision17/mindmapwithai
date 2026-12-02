import { describe, expect, it } from "vitest";
import { completionText } from "@/components/meetings/CompletionBanner";

describe("completion banner copy", () => {
  it("counts categories, moves and merges; renames and reorders only when not 0", () => {
    const base = { categories: 1, moved: 2, merged: 0, renamed: 0 };
    expect(completionText(base)).toBe("맵을 정리했어요: 카테고리 1 · 이동 2 · 통합 0");
    expect(completionText({ ...base, renamed: 2, reordered: 0 })).toBe("맵을 정리했어요: 카테고리 1 · 이동 2 · 통합 0 · 이름 2");
    expect(completionText({ ...base, categories: 0, moved: 0, reordered: 3 })).toBe("맵을 정리했어요: 카테고리 0 · 이동 0 · 통합 0 · 순서 3");
  });
});
