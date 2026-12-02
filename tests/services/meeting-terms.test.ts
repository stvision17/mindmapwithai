import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { eq } from "drizzle-orm";
import * as Y from "yjs";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { map, meetingMaterial, meetingReport } from "@/server/db/schema";
import { createAuth } from "@/server/auth/auth";
import type { AiRequest } from "@/server/ai/client";
import { createKeyedQueue } from "@/server/mcp/handler";
import { generateFinalReport, reorganizeMeeting, type MeetingAiDeps } from "@/server/meetings/ai";
import { applyTermInMap, revertTermInMap } from "@/server/meetings/map-writer";
import { isAiOwned } from "@/server/meetings/map-delta";
import { ensureMeetingMap } from "@/server/meetings/map";
import { MEETING_AI_USER_ID } from "@/server/meetings/system-user";
import { applyReview, applyTerm } from "@/server/meetings/review";
import { getMeetingDetail } from "@/server/meetings/service";
import { countTerm, mergeTermItems, replaceTerm } from "@/server/meetings/review-merge";
import type { TermChange, TermReviewItem } from "@/server/meetings/types";
import { createTestDb } from "../helpers/testDb";
import { TEST_SECRET, startCollab, waitFor, type CollabTestEnv } from "../helpers/collab";
import { signCollabToken } from "@/server/collab/auth";
import { blocking, finals, meetingFixture, newMeeting, reportOf, scripted, setFinals } from "../helpers/meetings";
import { createProjectFor } from "../helpers/fixtures";

// the runtime: its event bus (the collab server listens on it), the db for the route, and the map hook under test
const hoisted = vi.hoisted(() => ({ user: null as unknown, rt: {} as Record<string, unknown> }));
vi.mock("@/server/auth/session", () => ({ requireUser: async () => hoisted.user }));
vi.mock("@/server/runtime", () => ({ getRuntime: () => hoisted.rt }));

import { POST as termPOST } from "@/app/api/meetings/[id]/terms/[itemId]/route";

let db: DB;
let env: CollabTestEnv;
let owner: SessionUser;
let viewer: SessionUser;
let projectId: string;
let mapWrites: ReturnType<typeof createKeyedQueue>;
let mapCalls: { apply: number; revert: number };

const EMPTY_DELTA = { add: [], rewrite: [], remove: [], flags: [] };
const TERM = { from: "대쉬보드", to: "대시보드", reason: "자료의 표기" };

beforeEach(async () => {
  process.env.MEETINGS_ENABLED = "1";
  delete process.env.STT_FAKE;
  db = await createTestDb();
  const auth = createAuth(db, { secret: TEST_SECRET, baseURL: "http://localhost:9194" });
  hoisted.rt = { events: new EventEmitter() };
  ({ owner, viewer, projectId } = await meetingFixture(db));
  env = await startCollab({ db, auth });
  mapWrites = createKeyedQueue();
  mapCalls = { apply: 0, revert: 0 };
  const mdeps = () => ({ db, collab: env.handle, mapWrites });
  hoisted.user = owner;
  Object.assign(hoisted.rt, {
    db,
    meetingMapTerms: {
      apply: (id: string, uid: string, from: string, to: string) => (mapCalls.apply++, applyTermInMap(mdeps(), id, uid, from, to)),
      revert: (id: string, uid: string, changes: TermChange[]) => (mapCalls.revert++, revertTermInMap(mdeps(), id, uid, changes)),
    },
  });
});

afterEach(async () => {
  await env.close();
});

const deps = (api: ReturnType<typeof scripted>["client"] | null): MeetingAiDeps => ({ db, api, cli: null, collab: env.handle, mapWrites });

const answer = (o: { terms?: unknown[]; review?: unknown[]; summary?: string[] } = {}) => ({
  report: { summary: o.summary ?? ["요약"], decisions: [], todos: [] },
  review: o.review ?? [],
  delta: EMPTY_DELTA,
  terms: o.terms ?? [TERM],
});

const texts = async (id: string) => (await finals(db, id)).map((g) => g.text);
const terms = async (id: string) => (await reportOf(db, id)).termReview;

async function liveDoc(mapId: string): Promise<Y.Doc> {
  const live = env.handle.getLiveState(mapId);
  const state = live ?? (await db.select({ ydoc: map.ydoc }).from(map).where(eq(map.id, mapId)))[0].ydoc!;
  const d = new Y.Doc();
  Y.applyUpdate(d, state);
  return d;
}
const rawNode = async (mapId: string, id: string) => (await liveDoc(mapId)).getMap("nodes").get(id) as Y.Map<unknown>;
const rootId = async (mapId: string) =>
  [...((await liveDoc(mapId)).getMap("nodes") as Y.Map<Y.Map<unknown>>).values()].find((n) => !n.get("parentId"))!.get("id") as string;

/** Adds a node under the root as `actor` (meeting-ai = AI-owned). */
async function addAs(mapId: string, actor: string, text: string, extra: Record<string, unknown> = {}) {
  const parentId = await rootId(mapId);
  const id = crypto.randomUUID();
  await env.handle.editMap(mapId, { userId: actor, kind: "ai" }, (doc) => {
    const m = new Y.Map<unknown>();
    const keys = { id, parentId, text, order: "z", collapsed: false, color: null, emoji: null, note: "", links: [], ...extra };
    for (const [k, v] of Object.entries(keys)) m.set(k, v);
    (doc.getMap("nodes") as Y.Map<Y.Map<unknown>>).set(id, m);
  });
  return id;
}

/** A person's live connection to the map (writes are stamped human). */
async function person(mapId: string) {
  const c = env.connect(signCollabToken(TEST_SECRET, owner.id), mapId);
  const nodes = c.doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
  await waitFor(() => nodes.size > 0, 8000, "client synced");
  return { c, nodes };
}

async function addHuman(mapId: string, text: string) {
  const { c, nodes } = await person(mapId);
  const parentId = [...nodes.values()].find((n) => !n.get("parentId"))!.get("id");
  const id = crypto.randomUUID();
  c.doc.transact(() => {
    const m = new Y.Map<unknown>();
    const keys = { id, parentId, text, order: "y", collapsed: false, color: null, emoji: null, note: "", links: [] };
    for (const [k, v] of Object.entries(keys)) m.set(k, v);
    nodes.set(id, m);
  });
  await waitFor(async () => (await rawNode(mapId, id))?.get("editedKind") === "human", 8000, "human node on the server");
  return id;
}

/** A done meeting with these final segments and a final report made by `ans`. */
async function seeded(lines: string[], ans = answer()) {
  const id = await newMeeting(db, owner, projectId, { status: "done" });
  await setFinals(db, id, lines.map((t, i) => [i * 5_000, i * 5_000 + 4_000, t, 0] as [number, number, string, number]));
  const ai = scripted(() => ans);
  await generateFinalReport(deps(ai.client), id);
  const [item] = await terms(id);
  return { id, item, ai };
}

describe("🟣 term review: the final pass", () => {
  it("final pass stores term items; materials in the prompt", async () => {
    const id = await newMeeting(db, owner, projectId, { status: "done" });
    await db.insert(meetingMaterial).values({ meetingId: id, name: "자료.md", format: "md", markdown: "# KPI 대시보드 소개" });
    await setFinals(db, id, [[0, 4_000, "대쉬보드를 봅시다", 0]]);
    const ai = scripted((req: AiRequest<unknown>) => {
      expect(req.prompt).toContain("<materials>");
      expect(req.prompt).toContain("KPI 대시보드 소개");
      expect(req.system).toContain("prefer the spelling used in <materials>");
      return answer({ terms: [TERM, { from: "없는말", to: "x", reason: "없음" }] });
    });
    await generateFinalReport(deps(ai.client), id);
    expect(ai.calls).toHaveLength(1);
    const items = await terms(id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ from: "대쉬보드", to: "대시보드", reason: "자료의 표기", state: "open" });
  });

  it("terms are cleaned: from === to, over 100 characters, duplicates and past 30 are dropped", async () => {
    const long = "가".repeat(101);
    const many = Array.from({ length: 40 }, (_, k) => ({ from: `말${k}`, to: `말씀${k}`, reason: "r" }));
    const line = many.map((t) => t.from).join(" ");
    const { id } = await seeded([`대쉬보드 ${long} 같음 ${line}`], answer({
      terms: [TERM, { ...TERM, to: "대시 보드" }, { from: "같음", to: "같음", reason: "r" }, { from: long, to: "x", reason: "r" }, { from: "같음", to: long, reason: "r" }, ...many],
    }));
    const items = await terms(id);
    expect(items).toHaveLength(30);
    expect(items[0]).toMatchObject({ from: "대쉬보드", to: "대시보드" });
    expect(items.filter((t) => t.from === "대쉬보드")).toHaveLength(1);
    expect(items.some((t) => t.from === "같음" || t.from === long)).toBe(false);
  });

  it("mergeTermItems keeps decided items and drops fresh ones with the same from", () => {
    const t = (id: string, from: string, state: TermReviewItem["state"]): TermReviewItem => ({ id, from, to: `${from}!`, reason: "r", state });
    const out = mergeTermItems([t("a", "가", "accepted"), t("b", "나", "open"), t("c", "다", "skipped")], [t("d", "가", "open"), t("e", "나", "open"), t("f", "라", "open")]);
    expect(out.map((x) => x.id)).toEqual(["a", "c", "e", "f"]);
    expect(mergeTermItems([], [t("a", "가", "open"), t("b", "나", "open")], 1)).toHaveLength(1);
  });
});

describe("🟣 term review: accept, edit, skip, revert", () => {
  it("accept replaces in all segments, the report, and map nodes; occurrences counted", async () => {
    const { id, item } = await seeded(["대쉬보드 첫 줄", "대쉬보드와 대쉬보드", "새 대쉬보드", "상관없는 줄"], answer({ summary: ["대쉬보드 검토"] }));
    const mapId = (await ensureMeetingMap(db, id))!;
    const aiNode = await addAs(mapId, MEETING_AI_USER_ID, "대쉬보드 정리", { note: "대쉬보드 메모", flag: { reason: "확인" } });
    const humanNode = await addHuman(mapId, "사람의 대쉬보드");
    const before = await getMeetingDetail(db, owner, id);
    expect(before.report?.termReview).toEqual([{ id: item.id, from: "대쉬보드", to: "대시보드", reason: "자료의 표기", state: "open", occurrences: 4 }]);

    await applyTerm(db, owner, id, item.id, "accept");
    expect(await texts(id)).toEqual(["대시보드 첫 줄", "대시보드와 대시보드", "새 대시보드", "상관없는 줄"]);
    expect((await reportOf(db, id)).final?.summary).toEqual(["대시보드 검토"]);
    const a = await rawNode(mapId, aiNode);
    expect(a.get("text")).toBe("대시보드 정리");
    expect(a.get("note")).toBe("대시보드 메모");
    expect(a.get("flag")).toEqual({ reason: "확인" });
    expect(isAiOwned(a)).toBe(true);
    const h = await rawNode(mapId, humanNode);
    expect(h.get("text")).toBe("사람의 대시보드");
    expect(h.get("editedBy")).toBe(owner.id);
    expect(isAiOwned(h)).toBe(false);
    const [done] = await terms(id);
    expect(done.state).toBe("accepted");
    expect(done.applied?.segments.map((c) => c.key)).toEqual(["0", "1", "2"]);
    expect(done.applied?.report).toEqual([{ key: "summary.0", before: "대쉬보드 검토", after: "대시보드 검토" }]);
    expect(done.applied?.nodes).toHaveLength(3);
    const after = await getMeetingDetail(db, owner, id);
    expect(after.report?.termReview[0]).toMatchObject({ state: "accepted", occurrences: 0 });
    expect(after.report?.termReview[0]).not.toHaveProperty("applied");
  });

  it("revert restores only untouched places; a later review fix on a place blocks it until undone (M1)", async () => {
    const { id, item } = await seeded(["대쉬보드 첫 줄", "새 대쉬보드"], answer({
      summary: ["대쉬보드 검토"],
      review: [{ kind: "fix", line: 2, original: "새", suggestion: "헌", reason: "r" }],
    }));
    const mapId = (await ensureMeetingMap(db, id))!;
    const aiNode = await addAs(mapId, MEETING_AI_USER_ID, "대쉬보드 정리");
    const humanNode = await addHuman(mapId, "사람의 대쉬보드");
    await applyTerm(db, owner, id, item.id, "accept");
    // a person changes the human node's text; a review fix changes segment 2
    const { c, nodes } = await person(mapId);
    await waitFor(() => nodes.get(humanNode)?.get("text") === "사람의 대시보드", 8000, "client sees the term");
    nodes.get(humanNode)!.set("text", "사람이 고친 대시보드");
    await waitFor(async () => (await rawNode(mapId, humanNode)).get("text") === "사람이 고친 대시보드", 8000, "edit on the server");
    c.destroy();
    const [fix] = (await reportOf(db, id)).review;
    await applyReview(db, owner, id, fix.id, "accept");
    expect(await texts(id)).toEqual(["대시보드 첫 줄", "헌 대시보드"]);
    // the later fix changed a place this term changed: refused, nothing changes
    await expect(applyTerm(db, owner, id, item.id, "revert")).rejects.toMatchObject({
      code: "CONFLICT", message: "나중에 바꾼 ‘새 → 헌’ 항목을 먼저 되돌려 주세요",
    });
    expect(await texts(id)).toEqual(["대시보드 첫 줄", "헌 대시보드"]);
    expect((await terms(id))[0].state).toBe("accepted");
    await applyReview(db, owner, id, fix.id, "revert");

    await applyTerm(db, owner, id, item.id, "revert");
    expect(await texts(id)).toEqual(["대쉬보드 첫 줄", "새 대쉬보드"]);
    expect((await reportOf(db, id)).final?.summary).toEqual(["대쉬보드 검토"]);
    expect((await rawNode(mapId, aiNode)).get("text")).toBe("대쉬보드 정리");
    expect((await rawNode(mapId, humanNode)).get("text")).toBe("사람이 고친 대시보드");
    expect((await terms(id))[0].state).toBe("reverted");
    // accept again after a revert works
    await applyTerm(db, owner, id, item.id, "accept");
    expect((await texts(id))[0]).toBe("대시보드 첫 줄");
  });

  it('text that already contained "to" is not corrupted on revert', async () => {
    const { id, item } = await seeded(["대시보드와 대쉬보드"]);
    await applyTerm(db, owner, id, item.id, "accept");
    expect(await texts(id)).toEqual(["대시보드와 대시보드"]);
    await applyTerm(db, owner, id, item.id, "revert");
    expect(await texts(id)).toEqual(["대시보드와 대쉬보드"]);
  });

  it("to containing from is applied once", async () => {
    const ans = answer({ terms: [{ from: "테스트", to: "테스트(용어)", reason: "테스트 용어" }] });
    const { id, item, ai } = await seeded(["테스트 문장"], ans);
    await applyTerm(db, owner, id, item.id, "accept");
    expect(await texts(id)).toEqual(["테스트(용어) 문장"]);
    expect((await getMeetingDetail(db, owner, id)).report?.termReview[0].occurrences).toBe(0);
    // a re-STT with the same raw text: the carry re-applies the term once, no AI call
    await setFinals(db, id, [[0, 4_000, "테스트 문장", 0]]);
    await generateFinalReport(deps(ai.client), id);
    expect(ai.calls).toHaveLength(1);
    expect(await texts(id)).toEqual(["테스트(용어) 문장"]);
    await applyTerm(db, owner, id, item.id, "revert");
    expect(await texts(id)).toEqual(["테스트 문장"]);
  });

  it("edit uses the typed words; a $& in them is literal", async () => {
    const { id, item } = await seeded(["대쉬보드 첫 줄"]);
    await applyTerm(db, owner, id, item.id, "edit", " $&대시 보드 ");
    expect(await texts(id)).toEqual(["$&대시 보드 첫 줄"]);
    expect((await terms(id))[0]).toMatchObject({ state: "accepted", to: "$&대시 보드", edited: true });
    for (const bad of ["", "  ", "가".repeat(101)]) {
      await expect(applyTerm(db, owner, id, item.id, "edit", bad)).rejects.toMatchObject({ code: "VALIDATION" });
    }
  });

  it("edit to the same words is refused; accept on an accepted item is a CONFLICT", async () => {
    const { id, item } = await seeded(["대쉬보드 첫 줄"]);
    await expect(applyTerm(db, owner, id, item.id, "edit", "대쉬보드")).rejects.toMatchObject({ code: "VALIDATION" });
    await applyTerm(db, owner, id, item.id, "accept");
    await expect(applyTerm(db, owner, id, item.id, "accept")).rejects.toMatchObject({ code: "CONFLICT", message: "이미 처리한 용어예요" });
    await expect(applyTerm(db, owner, id, item.id, "edit", "대시 보드")).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(applyTerm(db, owner, id, item.id, "skip")).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("skip writes nothing; a skipped item can still be accepted; revert of an open item does nothing", async () => {
    const { id, item } = await seeded(["대쉬보드 첫 줄"], answer({ summary: ["대쉬보드"] }));
    await applyTerm(db, owner, id, item.id, "revert");
    expect((await terms(id))[0].state).toBe("open");
    await applyTerm(db, owner, id, item.id, "skip");
    await applyTerm(db, owner, id, item.id, "skip");
    expect(await texts(id)).toEqual(["대쉬보드 첫 줄"]);
    expect((await reportOf(db, id)).final?.summary).toEqual(["대쉬보드"]);
    expect((await terms(id))[0].state).toBe("skipped");
    expect(mapCalls).toEqual({ apply: 0, revert: 0 });
    await applyTerm(db, owner, id, item.id, "accept");
    expect(await texts(id)).toEqual(["대시보드 첫 줄"]);
  });

  it("no place to change is a CONFLICT", async () => {
    const { id, item } = await seeded(["대쉬보드 첫 줄"]);
    await setFinals(db, id, [[0, 4_000, "다른 말", 0]]);
    await expect(applyTerm(db, owner, id, item.id, "accept")).rejects.toMatchObject({ code: "CONFLICT", message: "바꿀 곳이 없어요" });
    expect((await terms(id))[0].state).toBe("open");
  });

  it("two concurrent accepts apply once", async () => {
    const ans = answer({ terms: [{ from: "테스트", to: "테스트(용어)", reason: "r" }] });
    const { id, item } = await seeded(["테스트 문장"], ans);
    const mapId = (await ensureMeetingMap(db, id))!;
    const node = await addAs(mapId, MEETING_AI_USER_ID, "테스트 가지");
    const r = await Promise.allSettled([applyTerm(db, owner, id, item.id, "accept"), applyTerm(db, owner, id, item.id, "accept")]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(r.find((x) => x.status === "rejected")).toMatchObject({ reason: { code: "CONFLICT" } });
    expect(await texts(id)).toEqual(["테스트(용어) 문장"]);
    expect((await rawNode(mapId, node)).get("text")).toBe("테스트(용어) 가지");
    expect(mapCalls.apply).toBe(1);
  });

  it("viewer is FORBIDDEN; an unknown item is NOT_FOUND", async () => {
    const { id, item } = await seeded(["대쉬보드 첫 줄"]);
    await expect(applyTerm(db, viewer, id, item.id, "accept")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(applyTerm(db, owner, id, "nope", "accept")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await texts(id)).toEqual(["대쉬보드 첫 줄"]);
  });

  it("a map write failure after commit does not fail the accept", async () => {
    const { id, item } = await seeded(["대쉬보드 첫 줄"]);
    hoisted.rt.meetingMapTerms = {
      apply: async () => {
        throw new Error("collab down");
      },
      revert: async () => {},
    };
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await applyTerm(db, owner, id, item.id, "accept");
    spy.mockRestore();
    expect(await texts(id)).toEqual(["대시보드 첫 줄"]);
    expect((await terms(id))[0]).toMatchObject({ state: "accepted", applied: { nodes: [] } });
  });
});

describe("🟣 term review: re-runs", () => {
  it("re-STT carries an accepted term (R1)", async () => {
    const { id, item } = await seeded(["대쉬보드를 봅시다", "끝"]);
    await applyTerm(db, owner, id, item.id, "accept");
    // a re-STT: raw text again, the second line differs so the hash differs
    await setFinals(db, id, [[0, 4_000, "대쉬보드를 봅시다", 0], [5_000, 9_000, "끝입니다", 0]]);
    const ai = scripted(() => answer());
    await generateFinalReport(deps(ai.client), id);
    expect(ai.calls).toHaveLength(1);
    expect(await texts(id)).toEqual(["대시보드를 봅시다", "끝입니다"]);
    const items = await terms(id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: item.id, state: "accepted" });
    expect(items[0].applied?.segments).toEqual([{ key: "0", before: "대쉬보드를 봅시다", after: "대시보드를 봅시다" }]);
    await applyTerm(db, owner, id, item.id, "revert");
    expect(await texts(id)).toEqual(["대쉬보드를 봅시다", "끝입니다"]);
  });

  it("a run over already-applied text (boot requeue) keeps the revert data", async () => {
    const { id, item } = await seeded(["대쉬보드를 봅시다"]);
    await applyTerm(db, owner, id, item.id, "accept");
    const ai = scripted(() => answer());
    await generateFinalReport(deps(ai.client), id);
    expect(await texts(id)).toEqual(["대시보드를 봅시다"]);
    expect((await terms(id))[0].applied?.segments).toHaveLength(1);
    await applyTerm(db, owner, id, item.id, "revert");
    expect(await texts(id)).toEqual(["대쉬보드를 봅시다"]);
  });

  it("materials change defeats the hash skip", async () => {
    const { id } = await seeded(["대쉬보드를 봅시다"]);
    const ai = scripted(() => answer());
    await generateFinalReport(deps(ai.client), id);
    expect(ai.calls).toHaveLength(0);
    expect((await getMeetingDetail(db, owner, id)).materialsChanged).toBe(false);
    await db.insert(meetingMaterial).values({ meetingId: id, name: "자료.md", format: "md", markdown: "대시보드" });
    expect((await getMeetingDetail(db, owner, id)).materialsChanged).toBe(true);
    await generateFinalReport(deps(ai.client), id);
    expect(ai.calls).toHaveLength(1);
    expect((await getMeetingDetail(db, owner, id)).materialsChanged).toBe(false);
    await generateFinalReport(deps(ai.client), id);
    expect(ai.calls).toHaveLength(1);
  });

  it("an older meeting without a materials hash counts as no materials (R-d)", async () => {
    const { id } = await seeded(["대쉬보드를 봅시다"]);
    await db.update(meetingReport).set({ materialsHash: null }).where(eq(meetingReport.meetingId, id));
    expect((await getMeetingDetail(db, owner, id)).materialsChanged).toBe(false);
    const ai = scripted(() => answer());
    await generateFinalReport(deps(ai.client), id);
    expect(ai.calls).toHaveLength(0);
  });
});

describe("🟣 term review route", () => {
  const post = (id: string, itemId: string, body: unknown) =>
    termPOST(
      new Request(`http://localhost/api/meetings/${id}/terms/${itemId}`, { method: "POST", body: JSON.stringify(body) }),
      { params: Promise.resolve({ id, itemId }) },
    );

  it("the route answers the detail", async () => {
    const { id, item } = await seeded(["대쉬보드 첫 줄"]);
    const r = await post(id, item.id, { action: "accept" });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.report.termReview[0]).toMatchObject({ id: item.id, state: "accepted", occurrences: 0 });
    expect(body.report.termReview[0].applied).toBeUndefined();
    expect((await post(id, item.id, { action: "nope" })).status).toBe(400);
    expect((await post(id, item.id, { action: "edit" })).status).toBe(400);
  });

  it("the route is 404 when meetings are disabled", async () => {
    delete process.env.MEETINGS_ENABLED;
    expect((await post("m1", "t1", { action: "accept" })).status).toBe(404);
  });
});

describe("🟣 term review: fix round 1", () => {
  const KPI = { from: "케이피아이", to: "KPI", reason: "약어" };

  it("two terms in one place: the earlier revert is refused until the later one is undone (M1)", async () => {
    const id = await newMeeting(db, owner, projectId, { status: "done" });
    await setFinals(db, id, [[0, 4_000, "대쉬보드에서 케이피아이 확인", 0]]);
    await generateFinalReport(deps(scripted(() => answer({ summary: ["대쉬보드와 케이피아이"], terms: [TERM, KPI] })).client), id);
    const [a, b] = await terms(id);
    await applyTerm(db, owner, id, a.id, "accept");
    await applyTerm(db, owner, id, b.id, "accept");
    expect(await texts(id)).toEqual(["대시보드에서 KPI 확인"]);
    expect((await reportOf(db, id)).final?.summary).toEqual(["대시보드와 KPI"]);
    await expect(applyTerm(db, owner, id, a.id, "revert")).rejects.toMatchObject({
      code: "CONFLICT", message: "나중에 바꾼 ‘케이피아이 → KPI’ 항목을 먼저 되돌려 주세요",
    });
    expect(await texts(id)).toEqual(["대시보드에서 KPI 확인"]);
    await applyTerm(db, owner, id, b.id, "revert");
    await applyTerm(db, owner, id, a.id, "revert");
    expect(await texts(id)).toEqual(["대쉬보드에서 케이피아이 확인"]);
    expect((await reportOf(db, id)).final?.summary).toEqual(["대쉬보드와 케이피아이"]);
  });

  it("a meeting map moved to another project is not touched (M2)", async () => {
    const { id, item } = await seeded(["대쉬보드 첫 줄"]);
    const mapId = (await ensureMeetingMap(db, id))!;
    const node = await addAs(mapId, MEETING_AI_USER_ID, "대쉬보드 정리");
    const other = await createProjectFor(db, owner.id, "Other");
    await db.update(map).set({ projectId: other.id }).where(eq(map.id, mapId));
    await applyTerm(db, owner, id, item.id, "accept");
    expect(await texts(id)).toEqual(["대시보드 첫 줄"]);
    expect(mapCalls.apply).toBe(1);
    expect((await rawNode(mapId, node)).get("text")).toBe("대쉬보드 정리");
    expect((await terms(id))[0].applied?.nodes).toEqual([]);
  });

  it("a term accepted while a final pass runs holds in the new report (S1)", async () => {
    const { id, item } = await seeded(["대쉬보드를 봅시다"], answer({ summary: ["대쉬보드 검토"] }));
    await setFinals(db, id, [[0, 4_000, "대쉬보드를 다시 봅시다", 0]]);
    const ai = blocking(() => answer({ summary: ["대쉬보드 새 요약"] }));
    const run = generateFinalReport(deps(ai.client), id);
    await ai.started;
    await applyTerm(db, owner, id, item.id, "accept");
    ai.release();
    await run;
    const rep = await reportOf(db, id);
    expect(rep.final?.summary).toEqual(["대시보드 새 요약"]);
    expect(rep.termReview).toHaveLength(1);
    expect(rep.termReview[0]).toMatchObject({ state: "accepted" });
    expect(rep.termReview[0].applied?.report).toEqual([{ key: "summary.0", before: "대쉬보드 새 요약", after: "대시보드 새 요약" }]);
    await applyTerm(db, owner, id, item.id, "revert");
    expect((await reportOf(db, id)).final?.summary).toEqual(["대쉬보드 새 요약"]);
    expect(await texts(id)).toEqual(["대쉬보드를 다시 봅시다"]);
  });

  it("from guards: one character is dropped; a Latin term matches whole words only (S2)", async () => {
    expect(countTerm("APP AP 3AP AP-x", "AP", "API")).toBe(2);
    expect(replaceTerm("APP AP 3AP AP-x", "AP", "API")).toBe("APP API 3AP API-x");
    expect(replaceTerm("대시보드 대시", "대시", "대시보드")).toBe("대시보드 대시보드");
    const { id } = await seeded(["APP와 AP 그리고 대 하나"], answer({
      terms: [{ from: "대", to: "대시", reason: "r" }, { from: "PP", to: "QQ", reason: "r" }, { from: "AP", to: "API", reason: "r" }],
    }));
    const items = await terms(id);
    expect(items.map((t) => t.from)).toEqual(["AP"]);
    await applyTerm(db, owner, id, items[0].id, "accept");
    expect(await texts(id)).toEqual(["APP와 API 그리고 대 하나"]);
  });

  it("a re-STT with the same text and changed materials still carries the edits", async () => {
    const { id, item } = await seeded(["대쉬보드를 봅시다"]);
    await applyTerm(db, owner, id, item.id, "accept");
    await db.insert(meetingMaterial).values({ meetingId: id, name: "자료.md", format: "md", markdown: "대시보드" });
    await setFinals(db, id, [[0, 4_000, "대쉬보드를 봅시다", 0]]);
    const ai = scripted(() => answer());
    await generateFinalReport(deps(ai.client), id);
    expect(ai.calls).toHaveLength(1);
    expect(await texts(id)).toEqual(["대시보드를 봅시다"]);
    expect((await terms(id))).toHaveLength(1);
  });

  it("an accepted fix whose words a later term changed stays accepted over a run on the edited text (S5)", async () => {
    const { id, item } = await seeded(["새 보드 확인 대쉬보드"], answer({
      review: [{ kind: "fix", line: 1, original: "새 보드", suggestion: "대쉬보드", reason: "r" }],
    }));
    const [fix] = (await reportOf(db, id)).review;
    await applyReview(db, owner, id, fix.id, "accept");
    await applyTerm(db, owner, id, item.id, "accept");
    expect(await texts(id)).toEqual(["대시보드 확인 대시보드"]);
    // a run over the stored, edited segments (boot requeue): nothing is re-applied, nothing is dropped
    await generateFinalReport(deps(scripted(() => answer()).client), id);
    expect(await texts(id)).toEqual(["대시보드 확인 대시보드"]);
    const review = (await reportOf(db, id)).review;
    expect(review.find((r) => r.id === fix.id)).toMatchObject({ state: "accepted", suggestion: "대쉬보드" });
  });
  it("seam: an accepted term through 「자료로 다시 정리」: the segment texts stay as edited, the term stays accepted", async () => {
    const { id, item } = await seeded(["대쉬보드를 봅시다", "대쉬보드 끝"]);
    await applyTerm(db, owner, id, item.id, "accept");
    const edited = await texts(id);
    expect(edited).toEqual(["대시보드를 봅시다", "대시보드 끝"]);
    await db.insert(meetingMaterial).values({ meetingId: id, name: "새 자료.md", format: "md", markdown: "# 새 자료", terms: [], uploadedBy: owner.id });
    const ai = scripted((req) => (req.feature === "meeting_complete" ? { addCategory: [], move: [], merge: [], rename: [], reorder: [] } : answer({ summary: ["다시 정리한 요약"] })));
    await reorganizeMeeting(deps(ai.client), id, "all");
    // (the map holds only its root here, so the completion is skipped without a call)
    expect(ai.calls.map((c) => c.feature)).toEqual(["meeting_final"]);
    // R-a: the stored, edited segments are the input; nothing re-STTs or re-carries them
    expect(ai.calls[0].prompt).toContain("대시보드를 봅시다");
    expect(await texts(id)).toEqual(edited);
    expect((await terms(id)).find((t) => t.id === item.id)).toMatchObject({ state: "accepted" });
    expect((await reportOf(db, id)).final?.summary).toEqual(["다시 정리한 요약"]);
  });

  it("seam (final review Minor 1, parked): term accept, second run, fix accept, re-STT: the fix made over the corrected spelling is lost", async () => {
    const { id, item } = await seeded(["대쉬보드 새 보드 확인"]);
    await applyTerm(db, owner, id, item.id, "accept");
    expect(await texts(id)).toEqual(["대시보드 새 보드 확인"]);
    // a second run (the edited text differs from the stored hash) proposes a fix in the corrected spelling
    await generateFinalReport(
      deps(scripted(() => answer({ review: [{ kind: "fix", line: 1, original: "대시보드 새 보드", suggestion: "대시보드 새 화면", reason: "r" }] })).client),
      id,
    );
    const fix = (await reportOf(db, id)).review.find((r) => r.kind === "fix")!;
    await applyReview(db, owner, id, fix.id, "accept");
    expect(await texts(id)).toEqual(["대시보드 새 화면 확인"]);
    // a re-STT brings the raw text back: the term is carried again, the fix is not (parked: carryItems runs on raw text)
    await setFinals(db, id, [[0, 4_000, "대쉬보드 새 보드 확인", 0]]);
    await generateFinalReport(deps(scripted(() => answer()).client), id);
    expect(await texts(id)).toEqual(["대시보드 새 보드 확인"]);
    expect((await reportOf(db, id)).review.find((r) => r.id === fix.id)?.state).not.toBe("accepted");
  });
});
