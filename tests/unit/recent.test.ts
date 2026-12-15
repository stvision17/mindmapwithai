import { describe, expect, it } from "vitest";
import type { NodeData } from "@/lib/mindmap/doc";
import { RECENT_MS, recentMark, relativeAgo, recentTitle } from "@/lib/mindmap/recent";

const node = (o: Partial<NodeData>): NodeData => ({
  id: "n", parentId: null, text: "", order: 0, collapsed: false, color: null, emoji: null, icon: null,
  note: "", link: null, path: null, file: null, imageUrl: null, checked: null, editedBy: null, editedKind: null, editedAt: null, layout: null, flag: null, meetingSpan: null,
  ...o,
});
const NOW = 1_800_000_000_000;

describe("recentMark", () => {
  it("is null for unstamped nodes", () => {
    expect(recentMark(node({}), NOW)).toBeNull();
    expect(recentMark(node({ editedKind: "human" }), NOW)).toBeNull();
  });
  it("marks by kind inside the window", () => {
    expect(recentMark(node({ editedKind: "human", editedAt: NOW - 1000 }), NOW)).toBe("human");
    expect(recentMark(node({ editedKind: "ai", editedAt: NOW - 1000 }), NOW)).toBe("ai");
  });
  it("3 days - 1 ms is a mark, exactly 3 days is not", () => {
    expect(RECENT_MS).toBe(3 * 24 * 3600_000);
    expect(recentMark(node({ editedKind: "ai", editedAt: NOW - RECENT_MS + 1 }), NOW)).toBe("ai");
    expect(recentMark(node({ editedKind: "ai", editedAt: NOW - RECENT_MS }), NOW)).toBeNull();
  });
  it("tolerates a stamp slightly in the future (clock skew)", () => {
    expect(recentMark(node({ editedKind: "human", editedAt: NOW + 5000 }), NOW)).toBe("human");
  });
});

describe("relativeAgo / recentTitle", () => {
  const m = 60_000;
  it("formats", () => {
    expect(relativeAgo(0)).toBe("방금");
    expect(relativeAgo(59_999)).toBe("방금");
    expect(relativeAgo(-5000)).toBe("방금");
    expect(relativeAgo(m)).toBe("1분 전");
    expect(relativeAgo(59 * m)).toBe("59분 전");
    expect(relativeAgo(60 * m)).toBe("1시간 전");
    expect(relativeAgo(3 * 3600_000)).toBe("3시간 전");
    expect(relativeAgo(24 * 3600_000)).toBe("1일 전");
    expect(relativeAgo(2.5 * 24 * 3600_000)).toBe("2일 전");
  });
  it("a stamp ahead of now reads as 방금", () => {
    expect(recentTitle("민수", NOW - (NOW + 5000))).toBe("민수 · 방금");
  });
  it("title uses nickname or the unknown fallback", () => {
    expect(recentTitle("민수", 3 * 3600_000)).toBe("민수 · 3시간 전");
    expect(recentTitle(null, 0)).toBe("알 수 없는 사용자 · 방금");
  });
});
