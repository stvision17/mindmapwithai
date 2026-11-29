import { describe, expect, it } from "vitest";
import { NO_SELECTION, selectionReducer as r, type Selection } from "@/lib/mindmap/selection";

const sel = (primary: string, ...rest: string[]): Selection => ({ primary, ids: new Set([...rest, primary]) });
const ids = (s: Selection) => [...s.ids].sort();

describe("selectionReducer", () => {
  it("a value selects exactly one node (or none); the same single selection is kept as is", () => {
    const s = r(sel("a", "b"), "c");
    expect(s.primary).toBe("c");
    expect(ids(s)).toEqual(["c"]);
    expect(r(s, "c")).toBe(s);
    expect(r(s, null)).toBe(NO_SELECTION);
  });

  it("an updater that keeps the primary keeps a multi-selection", () => {
    const s = sel("a", "b");
    expect(r(s, (p) => p)).toBe(s);
    expect(ids(r(s, () => "z"))).toEqual(["z"]);
  });

  it("toggle adds (new primary) and removes (primary falls back to a remaining node)", () => {
    let s = r(r(NO_SELECTION, "a"), { toggle: "b" });
    expect(s.primary).toBe("b");
    expect(ids(s)).toEqual(["a", "b"]);
    s = r(s, { toggle: "b" });
    expect(s.primary).toBe("a");
    expect(ids(s)).toEqual(["a"]);
    expect(r(s, { toggle: "a" })).toBe(NO_SELECTION);
  });

  it("many replaces or adds; the primary stays if still selected, else the last boxed node", () => {
    expect(ids(r(sel("a"), { many: ["b", "c"], add: false }))).toEqual(["b", "c"]);
    expect(r(sel("a"), { many: ["b", "c"], add: false }).primary).toBe("c");
    const added = r(sel("a"), { many: ["b"], add: true });
    expect(ids(added)).toEqual(["a", "b"]);
    expect(added.primary).toBe("a");
    expect(r(sel("a"), { many: [], add: false })).toBe(NO_SELECTION);
  });

  it("keep drops vanished ids and moves the primary to a remaining one", () => {
    const s = sel("d", "a");
    expect(r(s, { keep: { a: 1, d: 1 } })).toBe(s);
    const pruned = r(s, { keep: { a: 1 } });
    expect(pruned.primary).toBe("a");
    expect(ids(pruned)).toEqual(["a"]);
    expect(r(s, { keep: {} })).toBe(NO_SELECTION);
  });
});
