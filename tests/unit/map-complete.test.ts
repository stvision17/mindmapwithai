import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addChild, FLAG_KEY, initDoc, SPAN_KEY } from "@/lib/mindmap/doc";
import { applyMapCompletion, COMPLETE_MAX_CATEGORIES, type CompleteOps } from "@/server/meetings/map-complete";

const EMPTY: CompleteOps = { addCategory: [], move: [], merge: [], rename: [], reorder: [] };
const ops = (o: Partial<CompleteOps>): CompleteOps => ({ ...EMPTY, ...o });

function setup() {
  const doc = new Y.Doc();
  const rootId = initDoc(doc, "회의: 주간회의");
  const nodes = doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
  const add = (parent: string, text: string, extra: Record<string, unknown> = {}) => {
    const id = addChild(doc, parent, text);
    const m = nodes.get(id)!;
    for (const [k, v] of Object.entries(extra)) m.set(k, v);
    return id;
  };
  const node = (id: string) => nodes.get(id);
  const snapshot = (id: string) => Object.fromEntries(node(id)!.entries());
  const childrenOf = (id: string) =>
    [...nodes.values()]
      .filter((m) => m.get("parentId") === id)
      .sort((a, b) => (a.get("order") as number) - (b.get("order") as number))
      .map((m) => m.get("id") as string);
  return { doc, rootId, nodes, add, node, snapshot, childrenOf };
}

describe("applyMapCompletion", () => {
  it("move keeps id, color, flag, span and stamp", () => {
    const { doc, rootId, add, node, snapshot, childrenOf } = setup();
    const id = add(rootId, "사람 가지", {
      color: "#ff0000",
      [FLAG_KEY]: { reason: "확인" },
      [SPAN_KEY]: { startMs: 1000, endMs: 2000 },
      editedBy: "u1",
      editedKind: "human",
      editedAt: 5,
    });
    const before = snapshot(id);
    const r = applyMapCompletion(doc, ops({ addCategory: [{ ref: "c", parent: rootId, text: "분류" }], move: [{ id, parent: "c" }] }), {
      commented: new Set(),
    });
    expect(r).toMatchObject({ categories: 1, moved: 1, merged: 0, renamed: 0, reordered: 0, dropped: [] });
    const after = snapshot(id);
    const cat = childrenOf(rootId).find((c) => c !== id)!;
    expect(node(cat)!.get("text")).toBe("분류");
    expect(after.parentId).toBe(cat);
    const { parentId: _p1, order: _o1, ...restBefore } = before;
    const { parentId: _p2, order: _o2, ...restAfter } = after;
    expect(restAfter).toEqual(restBefore);
  });

  it("merge moves children, deletes absorbed, unions spans", () => {
    const { doc, rootId, add, node, childrenOf } = setup();
    const keep = add(rootId, "예산", { [SPAN_KEY]: { startMs: 10, endMs: 20 } });
    const k1 = add(keep, "기존 하위");
    const absorb = add(rootId, "비용", { [SPAN_KEY]: { startMs: 5, endMs: 15 } });
    const a1 = add(absorb, "인건비");
    const a2 = add(absorb, "장비비");
    const r = applyMapCompletion(doc, ops({ merge: [{ keep, absorb: [absorb], text: "예산과 비용" }] }), { commented: new Set() });
    expect(r.merged).toBe(1);
    expect(r.dropped).toEqual([]);
    expect(node(absorb)).toBeUndefined();
    expect(childrenOf(keep)).toEqual([k1, a1, a2]);
    expect(node(keep)!.get(SPAN_KEY)).toEqual({ startMs: 5, endMs: 20 });
    expect(node(keep)!.get("text")).toBe("예산과 비용");
  });

  it("merge with a commented absorb subtree is skipped", () => {
    const { doc, rootId, add, nodes } = setup();
    const keep = add(rootId, "예산");
    const absorb = add(rootId, "비용");
    const child = add(absorb, "인건비");
    const before = Y.encodeStateAsUpdate(doc);
    const r = applyMapCompletion(doc, ops({ merge: [{ keep, absorb: [absorb] }] }), { commented: new Set([child]) });
    expect(r.merged).toBe(0);
    expect(r.dropped).toEqual([{ op: "merge", id: keep, reason: "has-comments" }]);
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
    expect(nodes.has(absorb)).toBe(true);
  });

  it("root, cycle, unknown id, a rename of a node that is no category or merge keep are dropped individually", () => {
    const { doc, rootId, add, node } = setup();
    const a = add(rootId, "가");
    const b = add(a, "나");
    const c = add(rootId, "다");
    const d = add(rootId, "라");
    const r = applyMapCompletion(
      doc,
      ops({
        move: [
          { id: rootId, parent: a },
          { id: a, parent: b },
          { id: "nope", parent: rootId },
          { id: c, parent: a },
        ],
        merge: [{ keep: c, absorb: [d] }],
        rename: [
          { id: b, seen: "나", text: "새 글" },
          { id: c, seen: " 다 ", text: "다 (정리)" },
        ],
      }),
      { commented: new Set() },
    );
    expect(r.moved).toBe(1);
    expect(r.renamed).toBe(1);
    expect(node(c)!.get("parentId")).toBe(a);
    expect(node(c)!.get("text")).toBe("다 (정리)");
    expect(node(b)!.get("text")).toBe("나");
    expect(r.dropped).toEqual([
      { op: "move", id: rootId, reason: "root" },
      { op: "move", id: a, reason: "cycle" },
      { op: "move", id: "nope", reason: "unknown-id" },
      { op: "rename", id: b, reason: "invalid" },
    ]);
  });

  it("merge rules: keep in absorb, absorb is an ancestor of keep, an id absorbed earlier are invalid; root never absorbed", () => {
    const { doc, rootId, add, node } = setup();
    const p = add(rootId, "위");
    const k = add(p, "아래");
    const x = add(rootId, "엑스");
    const y = add(rootId, "와이");
    const r = applyMapCompletion(
      doc,
      ops({
        merge: [
          { keep: k, absorb: [k] },
          { keep: k, absorb: [p] },
          { keep: y, absorb: [x] },
          { keep: k, absorb: [x] },
          { keep: y, absorb: [rootId] },
        ],
      }),
      { commented: new Set() },
    );
    expect(r.merged).toBe(1);
    expect(node(x)).toBeUndefined();
    expect(r.dropped.map((d) => d.reason)).toEqual(["invalid", "invalid", "invalid", "root"]);
  });

  it("rename and merge text keep the red flag", () => {
    const { doc, rootId, add, node } = setup();
    const a = add(rootId, "가", { [FLAG_KEY]: { reason: "확인" } });
    const a2 = add(rootId, "가2");
    const k = add(rootId, "나", { [FLAG_KEY]: { reason: "숫자" } });
    const ab = add(rootId, "다");
    const written: string[] = [];
    const nodes = doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
    const observer = (events: Y.YEvent<Y.AbstractType<unknown>>[]) => {
      for (const e of events) if (e.path.length === 1) for (const key of e.changes.keys.keys()) written.push(`${e.path[0]}:${key}`);
    };
    nodes.observeDeep(observer);
    const r = applyMapCompletion(
      doc,
      ops({ merge: [{ keep: k, absorb: [ab], text: "나다" }, { keep: a, absorb: [a2] }], rename: [{ id: a, seen: "가", text: "가가" }] }),
      { commented: new Set() },
    );
    expect(r).toMatchObject({ merged: 2, renamed: 1, dropped: [] });
    expect(node(a)!.get("text")).toBe("가가");
    nodes.unobserveDeep(observer);
    expect(node(a)!.get(FLAG_KEY)).toEqual({ reason: "확인" });
    expect(node(k)!.get(FLAG_KEY)).toEqual({ reason: "숫자" });
    // the flag is written in the same transaction as the text (the stamper would clear it otherwise)
    expect(written).toContain(`${a}:${FLAG_KEY}`);
    expect(written).toContain(`${k}:${FLAG_KEY}`);
  });

  it("reorder sets the listed children first, in that order; a parent may be a new category", () => {
    const { doc, rootId, add, childrenOf } = setup();
    const a = add(rootId, "가");
    const b = add(rootId, "나");
    const c = add(rootId, "다");
    const r = applyMapCompletion(doc, ops({ reorder: [{ parent: rootId, ids: [c, a] }] }), { commented: new Set() });
    expect(r.reordered).toBe(1);
    expect(childrenOf(rootId)).toEqual([c, a, b]);
    // a reorder that changes nothing is not counted
    const again = applyMapCompletion(doc, ops({ reorder: [{ parent: rootId, ids: [c, a] }] }), { commented: new Set() });
    expect(again.reordered).toBe(0);
  });

  it("reorder ids may name addCategory refs created in the same run", () => {
    const { doc, rootId, add, childrenOf } = setup();
    const a = add(rootId, "가");
    const b = add(rootId, "나");
    const r = applyMapCompletion(
      doc,
      ops({ addCategory: [{ ref: "c1", parent: rootId, text: "분류" }], reorder: [{ parent: rootId, ids: ["c1", b] }] }),
      { commented: new Set() },
    );
    expect(r).toMatchObject({ categories: 1, reordered: 1, dropped: [] });
    const kids = childrenOf(rootId);
    expect(kids).toHaveLength(3);
    expect(kids.slice(1)).toEqual([b, a]);
    expect(kids[0]).not.toBe("c1");
  });

  it("merge drops an absorb node with a note, link, path, image or check state (has-content); nothing is deleted", () => {
    const { doc, rootId, add, node } = setup();
    const keep = add(rootId, "예산");
    const cases: Record<string, unknown>[] = [{ note: "메모" }, { link: "https://example.com" }, { imageUrl: "/img/1.png" }, { checked: false }, { path: "\\\\NAS\\견적" }];
    const ids = cases.map((extra, i) => add(rootId, `비용 ${i}`, { note: "", link: null, imageUrl: null, checked: null, ...extra }));
    const plain = add(rootId, "빈 가지", { note: "  ", link: null, imageUrl: null, checked: null });
    const r = applyMapCompletion(doc, ops({ merge: [...ids.map((id) => ({ keep, absorb: [id] })), { keep, absorb: [plain] }] }), {
      commented: new Set(),
    });
    expect(r.dropped).toEqual(ids.map((id) => ({ op: "merge", id, reason: "has-content" })));
    for (const id of ids) expect(node(id)).toBeDefined();
    expect(r.merged).toBe(1);
    expect(node(plain)).toBeUndefined();
  });

  it("merge: more than 5 absorbs is invalid; each absorbed node counts toward the op cap", () => {
    const { doc, rootId, add, node } = setup();
    const six = Array.from({ length: 6 }, (_, i) => add(rootId, `여섯 ${i}`));
    const keepA = add(rootId, "큰 갈래");
    const keepB = add(rootId, "작은 갈래");
    const five = Array.from({ length: 5 }, (_, i) => add(rootId, `다섯 ${i}`));
    const four = Array.from({ length: 4 }, (_, i) => add(rootId, `넷 ${i}`));
    const movers = Array.from({ length: 75 }, (_, i) => add(rootId, `옮길 ${i}`));
    const r = applyMapCompletion(
      doc,
      ops({
        addCategory: [{ ref: "c", parent: rootId, text: "분류" }],
        move: movers.map((id) => ({ id, parent: "c" })),
        merge: [
          { keep: keepA, absorb: six },
          { keep: keepA, absorb: five }, // 76 applied + 5 > 80
          { keep: keepB, absorb: four }, // 76 + 4 = 80
        ],
        rename: [{ id: keepB, seen: "작은 갈래", text: "작은 갈래 정리" }],
      }),
      { commented: new Set() },
    );
    expect(r).toMatchObject({ categories: 1, moved: 75, merged: 1 });
    expect(r.dropped).toEqual([
      { op: "merge", id: keepA, reason: "invalid" },
      { op: "merge", id: keepA, reason: "cap" },
      { op: "rename", id: keepB, reason: "cap" },
    ]);
    for (const id of [...six, ...five]) expect(node(id)).toBeDefined();
    for (const id of four) expect(node(id)).toBeUndefined();
  });

  it("an absorb node or rename target edited after the outline was read is stale", () => {
    const { doc, rootId, add, node } = setup();
    const keep = add(rootId, "예산", { editedAt: 50 });
    const late = add(rootId, "비용", { editedAt: 200 });
    const early = add(rootId, "경비", { editedAt: 90 });
    const keep2 = add(rootId, "일정", { editedAt: 200 });
    const old = add(rootId, "날짜", { editedAt: 10 });
    const r = applyMapCompletion(
      doc,
      ops({
        merge: [
          { keep, absorb: [late] },
          { keep, absorb: [early] },
          { keep: keep2, absorb: [old] },
        ],
        rename: [
          { id: keep, seen: "예산", text: "예산 정리" },
          { id: keep2, seen: "일정", text: "일정 정리" },
        ],
      }),
      { commented: new Set(), readAt: 100 },
    );
    expect(r).toMatchObject({ merged: 2, renamed: 1 });
    expect(r.dropped).toEqual([
      { op: "merge", id: late, reason: "stale" },
      { op: "rename", id: keep2, reason: "stale" },
    ]);
    expect(node(late)).toBeDefined();
    expect(node(keep)!.get("text")).toBe("예산 정리");
    expect(node(keep2)!.get("text")).toBe("일정");
  });

  it("a merge's text never overwrites a keep edited after the outline was read: merged without it, noted", () => {
    const { doc, rootId, add, node } = setup();
    const keep = add(rootId, "사람이 고친 글", { editedAt: 200 });
    const ab = add(rootId, "비용");
    const keep2 = add(rootId, "예산", { editedAt: 50 });
    const ab2 = add(rootId, "경비");
    const r = applyMapCompletion(
      doc,
      ops({ merge: [{ keep, absorb: [ab], text: "모델 글" }, { keep: keep2, absorb: [ab2], text: "예산과 경비" }] }),
      { commented: new Set(), readAt: 100 },
    );
    expect(r.merged).toBe(2);
    expect(node(ab)).toBeUndefined();
    expect(node(keep)!.get("text")).toBe("사람이 고친 글");
    expect(node(keep2)!.get("text")).toBe("예산과 경비");
    expect(r.dropped).toEqual([{ op: "merge-text", id: keep, reason: "stale" }]);
  });

  it("rename: only a category added or a merge keep applied in this run (a ref names a new category)", () => {
    const { doc, rootId, add, node, childrenOf } = setup();
    const human = add(rootId, "사람 가지", { editedKind: "human" });
    const r = applyMapCompletion(
      doc,
      ops({
        addCategory: [{ ref: "c1", parent: rootId, text: "분류" }],
        rename: [
          { id: human, seen: "사람 가지", text: "바꾼 글" },
          { id: "c1", seen: "분류", text: "분류 (정리)" },
        ],
      }),
      { commented: new Set() },
    );
    expect(r).toMatchObject({ categories: 1, renamed: 1 });
    expect(r.dropped).toEqual([{ op: "rename", id: human, reason: "invalid" }]);
    expect(node(human)!.get("text")).toBe("사람 가지");
    expect(childrenOf(rootId).map((id) => node(id)!.get("text"))).toContain("분류 (정리)");
  });

  it("caps", () => {
    const { doc, rootId, childrenOf } = setup();
    const many = Array.from({ length: COMPLETE_MAX_CATEGORIES + 1 }, (_, i) => ({ ref: `c${i}`, parent: rootId, text: `분류 ${i}` }));
    const r = applyMapCompletion(doc, ops({ addCategory: many }), { commented: new Set() });
    expect(r.categories).toBe(15);
    expect(r.dropped).toEqual([{ op: "addCategory", id: "c15", reason: "cap" }]);
    expect(childrenOf(rootId)).toHaveLength(15);
  });
});
