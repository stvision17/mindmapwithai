import { describe, expect, it } from "vitest";
import { cleanScheduleCandidates, mergeScheduleCandidates } from "@/server/meetings/schedule-review";
import type { ScheduleCandidate } from "@/server/meetings/types";

const part = [
  { id: "s1", startMs: 4_000, text: "다음 주 월요일 오후 3시에 출시 회의 합시다" },
  { id: "s2", startMs: 9_000, text: "김철수 씨가 정리해 주세요" },
];
const o = { meetingDay: "2026-12-02", attendees: ["김철수", "이영희"] };

describe("cleanScheduleCandidates", () => {
  it("keeps a dated line and fills endDate", () => {
    const [c] = cleanScheduleCandidates([{ title: "출시 회의", startDate: "2026-12-08", line: 1 }], part, o);
    expect(c).toMatchObject({
      title: "출시 회의", startDate: "2026-12-08", endDate: "2026-12-08", atMs: part[0].startMs, quote: part[0].text, state: "open",
    });
    expect(c.id).toBeTruthy();
  });

  it("a date with a time after it (T or a space) keeps the date part; other junk is still dropped", () => {
    const wire = [
      { title: "T", startDate: "2026-12-08T14:00", endDate: "2026-12-09T09:30:00", line: 1 },
      { title: "space", startDate: "2026-12-08 14:00", line: 1 },
      { title: "junk", startDate: "2026-12-08x", line: 1 },
      { title: "no time", startDate: "2026-12-08T", line: 1 },
    ];
    const out = cleanScheduleCandidates(wire, part, o);
    expect(out.map((c) => [c.title, c.startDate, c.endDate])).toEqual([
      ["T", "2026-12-08", "2026-12-09"],
      ["space", "2026-12-08", "2026-12-08"],
    ]);
  });

  it("drops bad dates, out-of-range dates and bad lines", () => {
    const wire = ["2026-13-01", "다음 주", "2024-12-01", "2029-01-01"].map((startDate) => ({ title: "x", startDate, line: 1 }));
    wire.push({ title: "line 0", startDate: "2026-12-08", line: 0 }, { title: "line 3", startDate: "2026-12-08", line: 3 });
    expect(cleanScheduleCandidates(wire, part, o)).toEqual([]);
    // the range edges are inclusive
    const edges = ["2025-12-02", "2028-12-02"].map((startDate) => ({ title: "edge", startDate, line: 1 }));
    expect(cleanScheduleCandidates(edges, part, o)).toHaveLength(2);
  });

  it("an endDate before the start or out of range falls back to the start; a later one is kept", () => {
    const [a, b, c] = cleanScheduleCandidates(
      [
        { title: "a", startDate: "2026-12-08", endDate: "2026-12-01", line: 1 },
        { title: "b", startDate: "2026-12-08", endDate: "2026-12-10", line: 1 },
        { title: "c", startDate: "2026-12-08", endDate: "soon", line: 1 },
      ],
      part,
      o,
    );
    expect([a.endDate, b.endDate, c.endDate]).toEqual(["2026-12-08", "2026-12-10", "2026-12-08"]);
  });

  it("assignee kept only when an attendee", () => {
    const [a, b] = cleanScheduleCandidates(
      [
        { title: "a", startDate: "2026-12-08", assignee: "김철수", line: 2 },
        { title: "b", startDate: "2026-12-08", assignee: "박부장", line: 2 },
      ],
      part,
      o,
    );
    expect(a.assignee).toBe("김철수");
    expect(b.assignee).toBeUndefined();
  });

  it("cuts title, timeText and quote", () => {
    const long = [{ id: "s", startMs: 0, text: "가".repeat(300) }];
    const [c] = cleanScheduleCandidates(
      [{ title: "나".repeat(200), startDate: "2026-12-08", timeText: "다".repeat(50), line: 1 }],
      long,
      o,
    );
    expect([c.title.length, c.timeText!.length, c.quote.length]).toEqual([120, 30, 200]);
  });
});

const cand = (title: string, startDate: string, state: ScheduleCandidate["state"] = "open"): ScheduleCandidate => ({
  id: `${title}-${startDate}-${state}`, title, startDate, endDate: startDate, quote: "q", atMs: 0, state,
});

describe("mergeScheduleCandidates", () => {
  it("merge keeps approved and skips its duplicate", () => {
    const kept = [{ ...cand("출시 회의", "2026-12-08", "approved"), scheduleItemId: "item1" }];
    const out = mergeScheduleCandidates(kept, [cand(" 출시  회의", "2026-12-08"), cand("회고", "2026-12-09")]);
    expect(out.map((c) => c.title)).toEqual(["출시 회의", "회고"]);
    expect(out[0]).toBe(kept[0]);
  });

  it("replaces open kept items and caps the list", () => {
    const out = mergeScheduleCandidates([cand("옛 일정", "2026-12-08")], [cand("새 일정", "2026-12-08")]);
    expect(out.map((c) => c.title)).toEqual(["새 일정"]);
    const many = Array.from({ length: 40 }, (_, i) => cand(`t${i}`, "2026-12-08"));
    expect(mergeScheduleCandidates([], many)).toHaveLength(30);
  });

  it("a skipped item also blocks its duplicate, and same-title other-date items stay", () => {
    const out = mergeScheduleCandidates([cand("회의", "2026-12-08", "skipped")], [cand("회의", "2026-12-08"), cand("회의", "2026-12-15")]);
    expect(out.map((c) => `${c.state}:${c.startDate}`)).toEqual(["skipped:2026-12-08", "open:2026-12-15"]);
  });

  it("a reworded title on the same date and transcript time duplicates nothing", () => {
    const kept = [{ ...cand("출시 회의", "2026-12-08", "approved"), atMs: 4_000 }];
    const out = mergeScheduleCandidates(kept, [{ ...cand("제품 출시 회의", "2026-12-08"), atMs: 4_000 }, { ...cand("제품 출시 회의", "2026-12-08"), atMs: 9_000 }]);
    expect(out.map((c) => `${c.state}:${c.title}`)).toEqual(["approved:출시 회의", "open:제품 출시 회의"]);
    expect(out[1].atMs).toBe(9_000);
  });

  it("an assignee over 50 characters is cleared", () => {
    const name = "김".repeat(55);
    const [c] = cleanScheduleCandidates([{ title: "a", startDate: "2026-12-08", assignee: name, line: 1 }], part, { ...o, attendees: [name] });
    expect(c.assignee).toBeUndefined();
  });
});
