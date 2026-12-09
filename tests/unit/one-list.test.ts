import { describe, expect, it } from "vitest";
import { mergeMeetingRows } from "@/lib/mapViews";

const at = (h: number) => new Date(Date.UTC(2026, 11, 9, h));
const ids = (xs: ({ map: { id: string } } | { meeting: { id: string } })[]) => xs.map((x) => ("map" in x ? x.map.id : x.meeting.id));

describe("mergeMeetingRows", () => {
  it("slots meeting rows by the maps' sort key (recentAt), keeping the map order", () => {
    const maps = [
      { id: "b", recentAt: at(9) },
      { id: "a", recentAt: at(8) },
      { id: "c", recentAt: at(2) },
    ];
    const rows = [
      { id: "m1", updatedAt: at(10) },
      { id: "m2", updatedAt: at(3) },
      { id: "m3", updatedAt: at(1) },
    ];
    expect(ids(mergeMeetingRows(maps, rows))).toEqual(["m1", "b", "a", "m2", "c", "m3"]);
  });

  it("an old map I opened recently stays above a newer meeting row", () => {
    // b: edited at 1, opened at 9; a: edited at 8; meeting row at 6
    const maps = [
      { id: "b", updatedAt: at(1), recentAt: at(9) },
      { id: "a", updatedAt: at(8), recentAt: at(8) },
    ];
    expect(ids(mergeMeetingRows(maps, [{ id: "m", updatedAt: at(6) }]))).toEqual(["b", "a", "m"]);
  });

  it("works with either side empty", () => {
    expect(mergeMeetingRows([], [{ id: "m", updatedAt: at(1) }])).toEqual([{ meeting: { id: "m", updatedAt: at(1) } }]);
    expect(mergeMeetingRows([{ id: "a", recentAt: at(1) }], [])).toEqual([{ map: { id: "a", recentAt: at(1) } }]);
  });
});
