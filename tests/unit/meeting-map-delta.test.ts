import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  addChild,
  addChildWithOrder,
  FLAG_KEY,
  getTree,
  initDoc,
  markAi,
  moveNode,
  SPAN_KEY,
  updateNode,
  type TreeNode,
} from "@/lib/mindmap/doc";
import { applyOrganize } from "@/lib/mindmap/aiApply";
import { MAX_MAP_NODES } from "@/server/mcp/mapOps";
import { installStamper, type EditActor } from "@/server/collab/stamps";
import { MEETING_AI_USER_ID } from "@/server/meetings/system-user";
import { applyMeetingDelta, isAiOwned, MapDeltaSchema, type MapDelta } from "@/server/meetings/map-delta";
import type { DeltaResult } from "@/server/meetings/types";

const HUMAN = { who: "alice" };
const MEETING_AI = { who: "meeting-ai" };
const CLAUDE = { who: "claude" };
const ACTORS = new Map<unknown, EditActor>([
  [HUMAN, { userId: "alice", kind: "human" }],
  [MEETING_AI, { userId: MEETING_AI_USER_ID, kind: "ai" }],
  [CLAUDE, { userId: "claude-bot", kind: "ai" }],
]);

const lineSpans = Array.from({ length: 30 }, (_, i) => ({ startMs: i * 1000, endMs: i * 1000 + 900 }));

function setup() {
  const doc = new Y.Doc();
  const rootId = initDoc(doc, "회의: 주간");
  let t = 1000;
  installStamper(doc, (o) => ACTORS.get(o) ?? null, () => ++t);
  const nodes = doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
  const as = (origin: object, fn: () => string) => {
    let id = "";
    doc.transact(() => (id = fn()), origin);
    return id;
  };
  const ai = (parent: string, text: string) => as(MEETING_AI, () => addChild(doc, parent, text));
  const human = (parent: string, text: string) => as(HUMAN, () => addChild(doc, parent, text));
  const apply = (d: Partial<MapDelta>, mode: "live" | "final" = "live"): DeltaResult => {
    let r!: DeltaResult;
    const delta = MapDeltaSchema.parse(d);
    doc.transact(() => (r = applyMeetingDelta(doc, delta, { lineSpans, mode })), MEETING_AI);
    return r;
  };
  const node = (id: string) => nodes.get(id)!;
  const stamp = (id: string) => ({
    by: node(id).get("editedBy"),
    kind: node(id).get("editedKind"),
    at: node(id).get("editedAt"),
  });
  return { doc, rootId, nodes, ai, human, as, apply, node, stamp };
}

const flat = (t: TreeNode): TreeNode[] => [t, ...t.children.flatMap(flat)];
const reasons = (r: DeltaResult) => r.dropped.map((d) => d.reason);

describe("applyMeetingDelta: adds", () => {
  it("adds under ai, human and root parents", () => {
    const s = setup();
    const a = s.ai(s.rootId, "AI 가지");
    const h = s.human(s.rootId, "사람 가지");
    const r = s.apply({
      add: [
        { ref: "n1", parent: a, text: "  첫째  ", lines: [1, 2] },
        { ref: "n2", parent: h, text: "둘째", lines: [3, 3], note: "메모" },
        { ref: "n3", parent: s.rootId, text: "셋째", lines: [4, 6], flag: "숫자 확인" },
      ],
    });
    expect(r.added).toBe(3);
    expect(r.flagged).toBe(1);
    expect(r.dropped).toEqual([]);
    const tree = getTree(s.doc);
    const byText = new Map(flat(tree).map((n) => [n.text, n]));
    expect(byText.get("첫째")!.parentId).toBe(a);
    expect(byText.get("둘째")!.parentId).toBe(h);
    expect(byText.get("둘째")!.note).toBe("메모");
    expect(byText.get("셋째")!.parentId).toBe(s.rootId);
    expect(byText.get("첫째")!.meetingSpan).toEqual({ startMs: 0, endMs: 1900 });
    expect(byText.get("셋째")!.meetingSpan).toEqual({ startMs: 3000, endMs: 5900 });
    expect(byText.get("셋째")!.flag).toEqual({ reason: "숫자 확인" });
    for (const t of ["첫째", "둘째", "셋째"]) {
      expect(byText.get(t)!.editedKind).toBe("ai");
      expect(byText.get(t)!.editedBy).toBe(MEETING_AI_USER_ID);
    }
  });

  it("nested adds use refs", () => {
    const s = setup();
    const r = s.apply({
      add: [
        { ref: "a", parent: s.rootId, text: "1", lines: [1, 1] },
        { ref: "b", parent: "a", text: "1-1", lines: [1, 1] },
        { ref: "c", parent: "b", text: "1-1-1", lines: [1, 1] },
        { ref: "d", parent: "c", text: "too deep", lines: [1, 1] },
        { ref: "e", parent: "nope", text: "lost", lines: [1, 1] },
        { ref: "f", parent: "e", text: "lost child", lines: [1, 1] },
      ],
    });
    expect(r.added).toBe(3);
    expect(r.dropped).toEqual([
      { op: "add", id: "d", reason: "invalid" },
      { op: "add", id: "e", reason: "unknown-id" },
      { op: "add", id: "f", reason: "unknown-id" },
    ]);
    const tree = getTree(s.doc);
    expect(tree.children[0].text).toBe("1");
    expect(tree.children[0].children[0].text).toBe("1-1");
    expect(tree.children[0].children[0].children[0].text).toBe("1-1-1");
  });

  it("adding under a human parent leaves parent and sibling stamps unchanged", () => {
    const s = setup();
    const h = s.human(s.rootId, "사람 가지");
    const k1 = s.human(h, "사람 자식");
    const k2 = s.ai(h, "AI 자식");
    const before = [h, k1, k2].map(s.stamp);
    const orders = [h, k1, k2].map((id) => [s.node(id).get("order"), s.node(id).get("parentId")]);
    const r = s.apply({
      add: [
        { ref: "x", parent: h, text: "새 자식", lines: [1, 1] },
        { ref: "y", parent: h, text: "새 자식 2", lines: [2, 2] },
      ],
    });
    expect(r.added).toBe(2);
    expect([h, k1, k2].map(s.stamp)).toEqual(before);
    expect([h, k1, k2].map((id) => [s.node(id).get("order"), s.node(id).get("parentId")])).toEqual(orders);
  });

  it("drops invalid adds: empty or long text, bad lines, long note or flag reason, duplicate ref", () => {
    const s = setup();
    const r = s.apply({
      add: [
        { ref: "a", parent: s.rootId, text: "   ", lines: [1, 1] },
        { ref: "b", parent: s.rootId, text: "x".repeat(2001), lines: [1, 1] },
        { ref: "c", parent: s.rootId, text: "ok", lines: [0, 1] },
        { ref: "d", parent: s.rootId, text: "ok", lines: [3, 2] },
        { ref: "e", parent: s.rootId, text: "ok", lines: [1, 31] },
        { ref: "f", parent: s.rootId, text: "ok", lines: [1, 1], note: "n".repeat(20_001) },
        { ref: "h", parent: s.rootId, text: "ok", lines: [1, 1] },
        { ref: "h", parent: s.rootId, text: "dup", lines: [1, 1] },
      ],
    });
    expect(r.added).toBe(1);
    expect(reasons(r)).toEqual(Array(7).fill("invalid"));
  });

  it("stops adding at MAX_MAP_NODES", () => {
    const s = setup();
    s.doc.transact(() => {
      for (let i = 1; i < MAX_MAP_NODES - 1; i++) addChildWithOrder(s.doc, s.rootId, `n${i}`, i);
    });
    expect(s.nodes.size).toBe(MAX_MAP_NODES - 1);
    const r = s.apply({
      add: [
        { ref: "a", parent: s.rootId, text: "last", lines: [1, 1] },
        { ref: "b", parent: s.rootId, text: "over", lines: [1, 1] },
      ],
    });
    expect(r.added).toBe(1);
    expect(r.dropped).toEqual([{ op: "add", id: "b", reason: "map-full" }]);
    expect(s.nodes.size).toBe(MAX_MAP_NODES);
  });
});

describe("applyMeetingDelta: protection", () => {
  it("never rewrites a human node", () => {
    const s = setup();
    const h = s.human(s.rootId, "사람 글");
    s.as(HUMAN, () => (updateNode(s.doc, h, { note: "사람 메모" }), h));
    const before = s.stamp(h);
    const r = s.apply({ rewrite: [{ id: h, seen: "사람 글", text: "AI 글", note: "AI 메모" }] });
    expect(r.rewritten).toBe(0);
    expect(r.dropped).toEqual([{ op: "rewrite", id: h, reason: "protected" }]);
    expect(s.node(h).get("text")).toBe("사람 글");
    expect(s.node(h).get("note")).toBe("사람 메모");
    expect(s.stamp(h)).toEqual(before);
  });

  it("never rewrites an unstamped node", () => {
    const s = setup();
    // a legacy node: written by a transaction the stamper does not attribute
    let legacy = "";
    s.doc.transact(() => (legacy = addChild(s.doc, s.rootId, "옛 가지")));
    expect(s.node(legacy).get("editedKind")).toBeUndefined();
    const r = s.apply({
      rewrite: [
        { id: s.rootId, seen: "회의: 주간", text: "바뀐 제목" },
        { id: legacy, seen: "옛 가지", text: "새 가지" },
      ],
    });
    expect(r.rewritten).toBe(0);
    expect(r.dropped.map((d) => d.id)).toEqual([s.rootId, legacy]);
    expect(s.node(s.rootId).get("text")).toBe("회의: 주간");
    expect(s.node(legacy).get("text")).toBe("옛 가지");
    expect(s.node(legacy).get("editedKind")).toBeUndefined();
  });

  it("never deletes a human node", () => {
    const s = setup();
    const h = s.human(s.rootId, "사람 글");
    const r = s.apply({ remove: [{ id: h, seen: "사람 글" }] });
    expect(r.removed).toBe(0);
    expect(r.dropped).toEqual([{ op: "remove", id: h, reason: "protected" }]);
    expect(s.nodes.has(h)).toBe(true);
  });

  it("does not delete an ai parent with a human child", () => {
    const s = setup();
    const a = s.ai(s.rootId, "AI 부모");
    const h = s.human(a, "사람 자식");
    const r = s.apply({ remove: [{ id: a, seen: "AI 부모" }] });
    expect(r.dropped).toEqual([{ op: "remove", id: a, reason: "protected-descendant" }]);
    expect(s.nodes.has(a)).toBe(true);
    expect(s.nodes.has(h)).toBe(true);
  });

  it("never removes the root", () => {
    const s = setup();
    // even if the root were stamped meeting-ai
    s.node(s.rootId).set("editedKind", "ai");
    s.node(s.rootId).set("editedBy", MEETING_AI_USER_ID);
    expect(isAiOwned(s.node(s.rootId))).toBe(true);
    const r = s.apply({ remove: [{ id: s.rootId, seen: "회의: 주간" }] }, "final");
    expect(r.dropped).toEqual([{ op: "remove", id: s.rootId, reason: "root" }]);
    expect(s.nodes.has(s.rootId)).toBe(true);
  });

  it("remove of a large ai subtree is dropped", () => {
    const s = setup();
    const top = s.ai(s.rootId, "큰 가지");
    for (let i = 0; i < 5; i++) s.ai(top, `잎 ${i}`); // 6 nodes with the target
    expect(s.apply({ remove: [{ id: top, seen: "큰 가지" }] }, "live").dropped).toEqual([
      { op: "remove", id: top, reason: "too-large" },
    ]);
    expect(s.nodes.has(top)).toBe(true);
    const r = s.apply({ remove: [{ id: top, seen: "큰 가지" }] }, "final");
    expect(r.removed).toBe(1);
    expect(s.nodes.has(top)).toBe(false);

    const big = s.ai(s.rootId, "더 큰 가지");
    for (let i = 0; i < 20; i++) s.ai(big, `잎 ${i}`); // 21 nodes
    expect(s.apply({ remove: [{ id: big, seen: "더 큰 가지" }] }, "final").dropped).toEqual([
      { op: "remove", id: big, reason: "too-large" },
    ]);
    expect(s.nodes.has(big)).toBe(true);
  });

  it("deletes a small meeting-ai subtree", () => {
    const s = setup();
    const top = s.ai(s.rootId, "작은 가지");
    const leaf = s.ai(top, "잎");
    const keep = s.ai(s.rootId, "남는 가지");
    const r = s.apply({ remove: [{ id: top, seen: " 작은   가지 " }] });
    expect(r.removed).toBe(1);
    expect(r.dropped).toEqual([]);
    expect(s.nodes.has(top)).toBe(false);
    expect(s.nodes.has(leaf)).toBe(false);
    expect(s.nodes.has(keep)).toBe(true);
  });

  it("MCP/W-authored ai node is not touched", () => {
    const s = setup();
    const mcp = s.as(CLAUDE, () => addChild(s.doc, s.rootId, "MCP 가지"));
    const w = s.as(HUMAN, () => {
      const id = addChild(s.doc, s.rootId, "W 가지");
      markAi(s.doc, id);
      return id;
    });
    expect(s.node(mcp).get("editedKind")).toBe("ai");
    expect(s.node(w).get("editedKind")).toBe("ai");
    expect(s.node(w).get("editedBy")).toBe("alice");
    const before = [mcp, w].map(s.stamp);
    const r = s.apply({
      rewrite: [
        { id: mcp, seen: "MCP 가지", text: "x" },
        { id: w, seen: "W 가지", text: "y" },
      ],
      remove: [
        { id: mcp, seen: "MCP 가지" },
        { id: w, seen: "W 가지" },
      ],
      flags: [
        { id: mcp, reason: "r" },
        { id: w, reason: "r" },
      ],
    });
    expect(r.rewritten + r.removed + r.flagged).toBe(0);
    expect(reasons(r)).toEqual(Array(6).fill("protected"));
    expect(s.node(mcp).get("text")).toBe("MCP 가지");
    expect(s.node(w).get("text")).toBe("W 가지");
    expect(s.node(mcp).has(FLAG_KEY)).toBe(false);
    expect([mcp, w].map(s.stamp)).toEqual(before);
  });

  it("W-regrouped ai node is not rewritten/deleted by the next refresh", () => {
    const s = setup();
    const branch = s.ai(s.rootId, "논의");
    const a = s.ai(branch, "예산 늘리기로 함");
    const b = s.ai(branch, "일정은 다음 주");
    s.as(HUMAN, () => {
      applyOrganize(s.doc, branch, [
        { depth: 0, text: "결정" },
        { depth: 1, text: "예산 증액", id: a, from: "예산 늘리기로 함" },
        { depth: 1, text: "일정은 다음 주", id: b },
      ]);
      return "";
    });
    const tree = getTree(s.doc);
    const group = flat(tree).find((n) => n.text === "결정")!;
    expect(s.node(a).get("text")).toBe("예산 증액");
    for (const id of [group.id, a, b]) expect(isAiOwned(s.node(id))).toBe(false);
    const r = s.apply({
      rewrite: [
        { id: group.id, seen: "결정", text: "결정 사항" },
        { id: a, seen: "예산 증액", text: "예산 20% 증액" },
        { id: b, seen: "일정은 다음 주", text: "일정 다음 주 확정" },
      ],
      remove: [{ id: b, seen: "일정은 다음 주" }],
    });
    expect(reasons(r)).toEqual(Array(4).fill("protected"));
    expect(s.node(group.id).get("text")).toBe("결정");
    expect(s.node(a).get("text")).toBe("예산 증액");
    expect(s.nodes.has(b)).toBe(true);
  });

  it("human-moved ai node is protected", () => {
    const s = setup();
    const p1 = s.ai(s.rootId, "가지 1");
    const p2 = s.ai(s.rootId, "가지 2");
    const n = s.ai(p1, "옮길 가지");
    s.as(HUMAN, () => (moveNode(s.doc, n, p2, 0), n));
    expect(s.node(n).get("editedKind")).toBe("human");
    const r = s.apply({ rewrite: [{ id: n, seen: "옮길 가지", text: "x" }], remove: [{ id: n, seen: "옮길 가지" }] });
    expect(reasons(r)).toEqual(["protected", "protected"]);
    expect(s.node(n).get("text")).toBe("옮길 가지");
    expect(s.nodes.has(n)).toBe(true);
  });

  it("a node a person approved with 확인함 is never re-flagged, rewritten or deleted", () => {
    const s = setup();
    const n = s.ai(s.rootId, "오토 다섯 번");
    s.apply({ flags: [{ id: n, reason: "숫자 확인" }] });
    expect(s.node(n).get(FLAG_KEY)).toEqual({ reason: "숫자 확인" });
    s.doc.transact(() => s.node(n).delete(FLAG_KEY), HUMAN);
    expect(s.node(n).get("editedKind")).toBe("human");
    expect(s.node(n).get("editedBy")).toBe("alice");
    const r = s.apply({
      flags: [{ id: n, reason: "숫자 확인" }],
      rewrite: [{ id: n, seen: "오토 다섯 번", text: "오토 6번" }],
      remove: [{ id: n, seen: "오토 다섯 번" }],
    });
    expect(reasons(r)).toEqual(["protected", "protected", "protected"]);
    expect(s.node(n).has(FLAG_KEY)).toBe(false);
    expect(s.node(n).get("text")).toBe("오토 다섯 번");
    expect(s.nodes.has(n)).toBe(true);
  });
});

describe("applyMeetingDelta: rewrite, caps and churn", () => {
  it("skips a rewrite when live text differs from seen", () => {
    const s = setup();
    const n = s.ai(s.rootId, "회의 시작");
    const m = s.ai(s.rootId, "예산   논의\n중");
    const r = s.apply({
      rewrite: [
        { id: n, seen: "회의 시작함", text: "회의 시작 (10시)" },
        { id: m, seen: " 예산 논의 중 ", text: "예산 논의 완료", lines: [2, 3] },
      ],
    });
    expect(r.dropped).toEqual([{ op: "rewrite", id: n, reason: "stale" }]);
    expect(r.rewritten).toBe(1);
    expect(s.node(n).get("text")).toBe("회의 시작");
    expect(s.node(m).get("text")).toBe("예산 논의 완료");
    expect(s.node(m).get(SPAN_KEY)).toEqual({ startMs: 1000, endMs: 2900 });
  });

  it("drops unknown ids and keeps the valid ops", () => {
    const s = setup();
    const n = s.ai(s.rootId, "가지");
    let r!: DeltaResult;
    expect(() => {
      r = s.apply({
        add: [{ ref: "a", parent: s.rootId, text: "새 가지", lines: [1, 1] }],
        rewrite: [
          { id: "ghost", seen: "x", text: "y" },
          { id: n, seen: "가지", text: "고친 가지" },
        ],
        remove: [{ id: "ghost2", seen: "x" }],
        flags: [{ id: "ghost3", reason: "r" }],
      });
    }).not.toThrow();
    expect(r.dropped).toEqual([
      { op: "rewrite", id: "ghost", reason: "unknown-id" },
      { op: "remove", id: "ghost2", reason: "unknown-id" },
      { op: "flag", id: "ghost3", reason: "unknown-id" },
    ]);
    expect(r.added).toBe(1);
    expect(r.rewritten).toBe(1);
    expect(s.node(n).get("text")).toBe("고친 가지");
  });

  it("caps count only valid ops", () => {
    const s = setup();
    const invalid = Array.from({ length: 3 }, (_, i) => ({ ref: `bad${i}`, parent: "ghost", text: "x", lines: [1, 1] as [number, number] }));
    const valid = Array.from({ length: 16 }, (_, i) => ({ ref: `ok${i}`, parent: s.rootId, text: `가지 ${i}`, lines: [1, 1] as [number, number] }));
    const r = s.apply({ add: [...invalid.slice(0, 2), ...valid.slice(0, 8), invalid[2], ...valid.slice(8)] });
    expect(r.added).toBe(15);
    expect(r.dropped).toEqual([
      { op: "add", id: "bad0", reason: "unknown-id" },
      { op: "add", id: "bad1", reason: "unknown-id" },
      { op: "add", id: "bad2", reason: "unknown-id" },
      { op: "add", id: "ok15", reason: "cap" },
    ]);
  });

  it("caps rewrites, removes and flags per mode", () => {
    const s = setup();
    const ids = Array.from({ length: 12 }, (_, i) => s.ai(s.rootId, `가지 ${i}`));
    const r = s.apply({
      rewrite: ids.slice(0, 6).map((id, i) => ({ id, seen: `가지 ${i}`, text: `고침 ${i}` })),
      remove: ids.slice(6, 9).map((id, i) => ({ id, seen: `가지 ${i + 6}` })),
      flags: ids.slice(0, 11).map((id) => ({ id, reason: "확인" })),
    });
    expect(r.rewritten).toBe(5);
    expect(r.removed).toBe(2);
    // flags on removed nodes are invalid; the rest are capped at 10
    expect(r.flagged).toBe(Math.min(10, 11 - 2));
    expect(r.dropped.filter((d) => d.reason === "cap").map((d) => d.op)).toEqual(["rewrite", "remove"]);
  });

  it("identical rewrite writes nothing", () => {
    const s = setup();
    const n = s.ai(s.rootId, "그대로");
    s.as(MEETING_AI, () => (updateNode(s.doc, n, { note: "메모" }), s.node(n).set(SPAN_KEY, { startMs: 0, endMs: 900 }), n));
    const before = s.stamp(n);
    const sv = Y.encodeStateVector(s.doc);
    const r = s.apply({ rewrite: [{ id: n, seen: "그대로", text: "그대로", note: "메모", lines: [1, 1] }] });
    expect(r.rewritten).toBe(0);
    expect(r.dropped).toEqual([]);
    expect(s.stamp(n)).toEqual(before);
    expect(Y.encodeStateVector(s.doc)).toEqual(sv);
  });

  it("a lines-only rewrite updates meetingSpan; the same lines again write nothing (carry F5)", () => {
    const s = setup();
    const r0 = s.apply({ add: [{ ref: "a", parent: s.rootId, text: "예산", lines: [1, 1] }] });
    expect(r0.added).toBe(1);
    const id = [...s.nodes.keys()].find((k) => s.node(k).get("text") === "예산")!;
    const r = s.apply({ rewrite: [{ id, seen: "예산", lines: [1, 3] }] });
    expect(r.rewritten).toBe(1);
    expect(s.node(id).get(SPAN_KEY)).toEqual({ startMs: 0, endMs: 2900 });
    expect(s.node(id).get("text")).toBe("예산");
    const sv = Y.encodeStateVector(s.doc);
    const again = s.apply({ rewrite: [{ id, seen: "예산", text: "예산", lines: [1, 3] }] });
    expect(again.rewritten).toBe(0);
    expect(again.dropped).toEqual([]);
    expect(Y.encodeStateVector(s.doc)).toEqual(sv);
  });

  it("an add that repeats a sibling's text is dropped as duplicate (a re-run never appends)", () => {
    const s = setup();
    const h = s.human(s.rootId, "예산");
    s.ai(h, "300만 원");
    const r = s.apply({
      add: [
        { ref: "a", parent: h, text: " 300만  원 ", lines: [1, 1] },
        { ref: "b", parent: h, text: "400만 원", lines: [1, 1] },
        { ref: "c", parent: h, text: "400만 원", lines: [1, 1] },
        { ref: "d", parent: "b", text: "근거", lines: [1, 1] },
      ],
    });
    expect(r.added).toBe(2);
    expect(r.dropped).toEqual([
      { op: "add", id: "a", reason: "duplicate" },
      { op: "add", id: "c", reason: "duplicate" },
    ]);
  });

  it("a flags[] reason over 200 characters is cut to 200, like an add's (carry 7b)", () => {
    const s = setup();
    const n = s.ai(s.rootId, "가지");
    const r = s.apply({ flags: [{ id: n, reason: `  ${"가".repeat(250)}  ` }] });
    expect(r.flagged).toBe(1);
    expect(r.dropped).toEqual([]);
    expect(s.node(n).get(FLAG_KEY)).toEqual({ reason: "가".repeat(200) });
    const blank = s.apply({ flags: [{ id: n, reason: "   " }] });
    expect(blank.dropped).toEqual([{ op: "flag", id: n, reason: "invalid" }]);
  });

  it("a note-only rewrite keeps the flag and does not touch the text", () => {
    const s = setup();
    const n = s.ai(s.rootId, "가지");
    s.apply({ flags: [{ id: n, reason: "확인" }] });
    const r = s.apply({ rewrite: [{ id: n, seen: "가지", text: "가지", note: "새 메모" }] });
    expect(r.rewritten).toBe(1);
    expect(s.node(n).get("note")).toBe("새 메모");
    expect(s.node(n).get(FLAG_KEY)).toEqual({ reason: "확인" });
  });

  it("rewrite plus re-flag in one delta keeps the new flag; rewrite alone clears it", () => {
    const s = setup();
    const n = s.ai(s.rootId, "가지");
    const m = s.ai(s.rootId, "다른 가지");
    s.apply({ flags: [{ id: n, reason: "옛 이유" }, { id: m, reason: "옛 이유" }] });
    s.apply({
      rewrite: [
        { id: n, seen: "가지", text: "새 가지" },
        { id: m, seen: "다른 가지", text: "새 다른 가지" },
      ],
      flags: [{ id: n, reason: "새 이유" }],
    });
    expect(s.node(n).get(FLAG_KEY)).toEqual({ reason: "새 이유" });
    expect(s.node(m).has(FLAG_KEY)).toBe(false);
  });

  it("refresh never moves existing nodes", () => {
    const s = setup();
    const a = s.ai(s.rootId, "가");
    const b = s.human(s.rootId, "나");
    const c = s.ai(a, "다");
    const d = s.ai(b, "라");
    const e = s.ai(s.rootId, "마");
    const pos = () =>
      [s.rootId, a, b, c, d].map((id) => [id, s.node(id).get("parentId"), s.node(id).get("order")]);
    const before = pos();
    s.apply(
      {
        add: [
          { ref: "1", parent: a, text: "새1", lines: [1, 1] },
          { ref: "2", parent: b, text: "새2", lines: [1, 1] },
          { ref: "3", parent: s.rootId, text: "새3", lines: [1, 1] },
          { ref: "4", parent: "3", text: "새4", lines: [1, 1] },
        ],
        rewrite: [
          { id: c, seen: "다", text: "다다" },
          { id: d, seen: "라", text: "라라" },
        ],
        remove: [{ id: e, seen: "마" }],
        flags: [{ id: c, reason: "확인" }, { id: "4", reason: "확인" }],
      },
      "final",
    );
    expect(pos()).toEqual(before);
    expect(s.nodes.has(e)).toBe(false);
  });

  it("flags only AI-owned nodes", () => {
    const s = setup();
    const h = s.human(s.rootId, "사람");
    const a = s.ai(s.rootId, "AI");
    const r = s.apply({
      add: [{ ref: "n", parent: h, text: "새 가지", lines: [1, 1] }],
      flags: [
        { id: h, reason: "이상함" },
        { id: s.rootId, reason: "이상함" },
        { id: "n", reason: "새 가지 확인" },
        { id: a, reason: "x".repeat(201) },
      ],
    });
    expect(r.dropped).toEqual([
      { op: "flag", id: h, reason: "protected" },
      { op: "flag", id: s.rootId, reason: "root" },
    ]);
    // a long reason is cut to 200 (carry 7b), not dropped
    expect(r.flagged).toBe(2);
    expect(s.node(a).get(FLAG_KEY)).toEqual({ reason: "x".repeat(200) });
    expect(s.node(h).has(FLAG_KEY)).toBe(false);
    const added = flat(getTree(s.doc)).find((n) => n.text === "새 가지")!;
    expect(added.flag).toEqual({ reason: "새 가지 확인" });
    // clearing a flag
    s.apply({ flags: [{ id: added.id, reason: null }] });
    expect(s.node(added.id).has(FLAG_KEY)).toBe(false);
  });

  it("a rewrite that re-flags with the same reason keeps the flag", () => {
    const s = setup();
    const n = s.ai(s.rootId, "오토 다섯 번");
    s.apply({ flags: [{ id: n, reason: "숫자 확인" }] });
    const r = s.apply({
      rewrite: [{ id: n, seen: "오토 다섯 번", text: "오토 여섯 번" }],
      flags: [{ id: n, reason: "숫자 확인" }],
    });
    expect(r.rewritten).toBe(1);
    expect(r.dropped).toEqual([]);
    expect(s.node(n).get("text")).toBe("오토 여섯 번");
    expect(s.node(n).get(FLAG_KEY)).toEqual({ reason: "숫자 확인" });
  });

  it("flags carried on adds share the flags cap; over it the add stays without its flag", () => {
    const s = setup();
    const a = s.ai(s.rootId, "AI 가지");
    const adds = Array.from({ length: 12 }, (_, i) => ({
      ref: `f${i}`, parent: s.rootId, text: `가지 ${i}`, lines: [1, 1] as [number, number], flag: "확인",
    }));
    const r = s.apply({ add: adds, flags: [{ id: a, reason: "확인" }] });
    expect(r.added).toBe(12);
    expect(r.flagged).toBe(10);
    expect(r.dropped).toEqual([
      { op: "flag", id: "f10", reason: "cap" },
      { op: "flag", id: "f11", reason: "cap" },
      { op: "flag", id: a, reason: "cap" },
    ]);
    const byText = new Map(flat(getTree(s.doc)).map((n) => [n.text, n]));
    expect(byText.get("가지 9")!.flag).toEqual({ reason: "확인" });
    expect(byText.get("가지 10")!.flag).toBeNull();
    expect(byText.get("가지 11")!.flag).toBeNull();
    expect(s.node(a).has(FLAG_KEY)).toBe(false);
  });

  it("a bad flag reason on an add keeps the add: long is truncated, empty means no flag", () => {
    const s = setup();
    const r = s.apply({
      add: [
        { ref: "long", parent: s.rootId, text: "긴 이유", lines: [1, 1], flag: "가".repeat(250) },
        { ref: "empty", parent: s.rootId, text: "빈 이유", lines: [1, 1], flag: "   " },
      ],
    });
    expect(r.added).toBe(2);
    expect(r.flagged).toBe(1);
    expect(r.dropped).toEqual([]);
    const byText = new Map(flat(getTree(s.doc)).map((n) => [n.text, n]));
    expect(byText.get("긴 이유")!.flag).toEqual({ reason: "가".repeat(200) });
    expect(byText.get("빈 이유")!.flag).toBeNull();
  });

  it("an unchanged flag op writes nothing", () => {
    const s = setup();
    const n = s.ai(s.rootId, "가지");
    const m = s.ai(s.rootId, "다른 가지");
    s.apply({ flags: [{ id: n, reason: "확인" }] });
    const sv = Y.encodeStateVector(s.doc);
    const r = s.apply({ flags: [{ id: n, reason: " 확인 " }, { id: m, reason: null }] });
    expect(r.flagged).toBe(0);
    expect(r.dropped).toEqual([]);
    expect(Y.encodeStateVector(s.doc)).toEqual(sv);
  });

  it("a remove that would take a new add's parent with it is dropped", () => {
    const s = setup();
    const a = s.ai(s.rootId, "가지");
    const r = s.apply({
      add: [{ ref: "n", parent: a, text: "새 자식", lines: [1, 1] }],
      remove: [{ id: a, seen: "가지" }],
    });
    expect(r.added).toBe(1);
    expect(r.dropped).toEqual([{ op: "remove", id: a, reason: "invalid" }]);
    expect(s.nodes.has(a)).toBe(true);
  });

  it("nested and duplicate removes never throw", () => {
    const s = setup();
    const a = s.ai(s.rootId, "가");
    const b = s.ai(a, "나");
    const r = s.apply(
      { remove: [{ id: b, seen: "나" }, { id: a, seen: "가" }, { id: a, seen: "가" }] },
      "final",
    );
    expect(s.nodes.has(a)).toBe(false);
    expect(s.nodes.has(b)).toBe(false);
    expect(r.removed).toBe(2);
    expect(r.dropped).toEqual([{ op: "remove", id: a, reason: "invalid" }]);
  });
});
