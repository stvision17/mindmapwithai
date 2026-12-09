import { describe, it, expect } from "vitest";
import { filterMaps, filterMeetingRows, parseFilters, tagsOf } from "@/lib/mapFilters";

const mk = (tags: string[], isFavorite = false, folderId: string | null = null) => ({ tags, isFavorite, folderId });

describe("map filters", () => {
  const maps = [mk(["기획", "급함"], true, "f1"), mk(["기획"]), mk([], false, "f1")];
  it("filters by tag, favorites and folder", () => {
    expect(filterMaps(maps, { tag: "기획" })).toHaveLength(2);
    expect(filterMaps(maps, { fav: true })).toHaveLength(1);
    expect(filterMaps(maps, { folder: "f1" })).toHaveLength(2);
    expect(filterMaps(maps, { folder: "none" })).toHaveLength(1);
    expect(filterMaps(maps, { tag: "기획", folder: "f1", fav: true })).toHaveLength(1);
  });
  it("lists tags by usage and parses url params", () => {
    expect(tagsOf(maps)).toEqual(["기획", "급함"]);
    expect(parseFilters({ tag: " a ", fav: "1", folder: ["x"] })).toEqual({ tag: "a", fav: true, folder: "x" });
    expect(parseFilters({})).toEqual({ tag: undefined, fav: false, folder: undefined });
  });
});

describe("filterMeetingRows", () => {
  const rows = [{ title: "주간 회의" }, { title: "Design Review" }];
  it("keeps all rows without filters and matches a search on the title", () => {
    expect(filterMeetingRows(rows, {})).toEqual(rows);
    expect(filterMeetingRows(rows, {}, " design ")).toEqual([{ title: "Design Review" }]);
  });
  it("hides them under a tag, favorite or folder filter", () => {
    for (const f of [{ tag: "x" }, { fav: true }, { folder: "none" }]) expect(filterMeetingRows(rows, f)).toEqual([]);
  });
});
