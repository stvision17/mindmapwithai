import { describe, it, expect } from "vitest";
import { monthGrid, parseMonth, shiftMonth, groupActivity } from "@/lib/calendar";

describe("calendar helpers", () => {
  it("parseMonth accepts YYYY-MM and falls back to the current KST month", () => {
    const now = new Date("2026-11-27T03:00:00Z");
    expect(parseMonth("2026-02", now)).toBe("2026-02");
    expect(parseMonth("2026-13", now)).toBe("2026-11");
    expect(parseMonth("abc", now)).toBe("2026-11");
    expect(parseMonth(undefined, now)).toBe("2026-11");
    // 23:30 UTC on Nov 30 is already December in Seoul.
    expect(parseMonth(undefined, new Date("2026-11-30T23:30:00Z"))).toBe("2026-12");
  });

  it("shiftMonth crosses year boundaries", () => {
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");
  });

  it("monthGrid covers whole Sunday-first weeks around the month", () => {
    const g = monthGrid("2026-11"); // Nov 1 2026 is a Sunday, Nov 30 a Monday
    expect(g.days[0].day).toBe("2026-11-01");
    expect(g.days.length % 7).toBe(0);
    expect(g.days.at(-1)!.day).toBe("2026-12-05");
    expect(g.days.filter((d) => d.inMonth)).toHaveLength(30);
    expect(g.from).toBe("2026-11-01");
    expect(g.to).toBe("2026-12-05");
    const feb = monthGrid("2026-02"); // Feb 1 2026 is a Sunday, 28 days -> exactly 4 weeks
    expect(feb.days).toHaveLength(28);
    const jan = monthGrid("2026-01"); // Jan 1 2026 is a Thursday
    expect(jan.days[0].day).toBe("2025-12-28");
    expect(jan.days.length).toBeLessThanOrEqual(42);
  });

  it("groupActivity buckets by day, created before edited", () => {
    const g = groupActivity([
      { day: "2026-11-02", mapId: "a", title: "A", kind: "edited" },
      { day: "2026-11-02", mapId: "a", title: "A", kind: "created" },
      { day: "2026-11-03", mapId: "b", title: "B", kind: "edited" },
    ]);
    expect(g.get("2026-11-02")!.map((x) => x.kind)).toEqual(["created", "edited"]);
    expect(g.get("2026-11-03")).toHaveLength(1);
  });
});
