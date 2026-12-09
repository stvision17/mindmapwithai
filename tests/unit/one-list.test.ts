import { describe, expect, it } from "vitest";
import { mergeMeetingRows } from "@/lib/mapViews";

const at = (h: number) => new Date(Date.UTC(2026, 11, 9, h));

describe("mergeMeetingRows", () => {
  it("keeps the maps' own order and slots each meeting row before the first map edited earlier", () => {
    // b comes before a although a was edited later (b was opened recently): the map order wins
    const maps = [
      { id: "b", updatedAt: at(5) },
      { id: "a", updatedAt: at(8) },
      { id: "c", updatedAt: at(2) },
    ];
    const rows = [
      { id: "m1", updatedAt: at(9) },
      { id: "m2", updatedAt: at(3) },
      { id: "m3", updatedAt: at(1) },
    ];
    const got = mergeMeetingRows(maps, rows).map((x) => ("map" in x ? x.map.id : x.meeting.id));
    expect(got).toEqual(["m1", "b", "a", "m2", "c", "m3"]);
  });

  it("works with either side empty", () => {
    expect(mergeMeetingRows([], [{ id: "m", updatedAt: at(1) }])).toEqual([{ meeting: { id: "m", updatedAt: at(1) } }]);
    expect(mergeMeetingRows([{ id: "a", updatedAt: at(1) }], [])).toEqual([{ map: { id: "a", updatedAt: at(1) } }]);
  });
});
