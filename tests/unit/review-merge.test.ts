import { describe, expect, it } from "vitest";
import { mergeReviewItems } from "@/server/meetings/review-merge";
import type { ReviewItem } from "@/server/meetings/types";

let n = 0;
const item = (o: Partial<ReviewItem> & Pick<ReviewItem, "kind" | "seq" | "original">): ReviewItem => ({
  id: `i${n++}`, segmentId: `s${o.seq}`, reason: "r", state: "open", ...o,
});

describe("mergeReviewItems", () => {
  it("keeps decided items and drops fresh duplicates", () => {
    const kept = [
      item({ kind: "fix", seq: 0, original: "삼백만", suggestion: "300만", state: "accepted" }),
      item({ kind: "flag", seq: 1, original: "월요일" }),
    ];
    const fresh = [
      item({ kind: "fix", seq: 0, original: "삼백만", suggestion: "300만" }),
      item({ kind: "flag", seq: 1, original: "월요일" }),
      item({ kind: "fix", seq: 2, original: "가", suggestion: "나" }),
    ];
    const out = mergeReviewItems(kept, fresh, 100);
    expect(out).toHaveLength(3);
    expect(out[0].id).toBe(kept[0].id);
    expect(out[1].id).toBe(fresh[1].id);
    expect(out[2].id).toBe(fresh[2].id);
  });

  it("fresh item matching a kept item's suggestion is dropped", () => {
    const kept = [item({ kind: "flag", seq: 0, original: "대쉬보드", suggestion: "대시보드", state: "accepted", edited: true })];
    const fresh = [item({ kind: "flag", seq: 0, original: "대시보드" })];
    expect(mergeReviewItems(kept, fresh, 100)).toEqual(kept);
  });

  it("caps at max with kept items first", () => {
    const kept = [1, 2, 3].map((k) => item({ kind: "flag", seq: k, original: `k${k}`, state: "accepted" }));
    const fresh = [4, 5, 6, 7, 8].map((k) => item({ kind: "flag", seq: k, original: `f${k}` }));
    const out = mergeReviewItems(kept, fresh, 4);
    expect(out).toHaveLength(4);
    expect(out.slice(0, 3)).toEqual(kept);
  });
});
