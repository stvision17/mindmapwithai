import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { and, eq } from "drizzle-orm";
import * as Y from "yjs";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { aiCallLog, comment, map, mapVersion, meeting, meetingReport } from "@/server/db/schema";
import { createAuth } from "@/server/auth/auth";
import type { AiClient, AiRequest } from "@/server/ai/client";
import { createFakeAiClient } from "@/server/ai/fake";
import { FLAG_KEY } from "@/lib/mindmap/doc";
import { createKeyedQueue } from "@/server/mcp/handler";
import { generateFinalReport, reorganizeMeeting, saveFinal, type MeetingAiDeps } from "@/server/meetings/ai";
import { claimCompletion, COMPLETION_VERSION_LABEL } from "@/server/meetings/map-complete";
import { ensureMeetingMap } from "@/server/meetings/map";
import { MEETING_AI_USER_ID } from "@/server/meetings/system-user";
import { applyReview } from "@/server/meetings/review";
import { approveSchedule } from "@/server/meetings/schedule-review";
import { addMaterial } from "@/server/meetings/materials";
import { getMeetingDetail, markCompletionUndone, requestReorganize } from "@/server/meetings/service";
import { restoreVersion } from "@/server/services/versions";
import { subscribe, type MeetingEvent } from "@/server/meetings/events";
import { createTestDb } from "../helpers/testDb";
import { TEST_SECRET, startCollab, waitFor, type CollabTestEnv } from "../helpers/collab";
import { signCollabToken } from "@/server/collab/auth";
import { meetingFixture, newMeeting, reportOf, setFinals } from "../helpers/meetings";
import { createProjectFor, grantFeatures } from "../helpers/fixtures";
import { FEATURE_OFF_MESSAGES } from "@/server/authz/features";

// the runtime: its event bus (the collab server listens on it), the db, and the reorganize hook under test
const hoisted = vi.hoisted(() => ({ rt: {} as Record<string, unknown> }));
vi.mock("@/server/runtime", () => ({ getRuntime: () => hoisted.rt }));

let db: DB;
let env: CollabTestEnv;
let owner: SessionUser;
let viewer: SessionUser;
let projectId: string;
let mapWrites: ReturnType<typeof createKeyedQueue>;
let ai: { client: AiClient; calls: AiRequest<unknown>[] };
let sttKicks: string[];
const unsubs: (() => void)[] = [];

const EMPTY_DELTA = { add: [], rewrite: [], remove: [], flags: [] };
const NO_OPS = { addCategory: [], move: [], merge: [], rename: [], reorder: [] };

/** Records every request; answers with `answer` when given (schema-checked), else the fake AI. */
function recording(answer?: (req: AiRequest<unknown>) => unknown) {
  const fake = createFakeAiClient();
  const calls: AiRequest<unknown>[] = [];
  const client: AiClient = {
    async generate<T>(req: AiRequest<T>): Promise<T> {
      calls.push(req as AiRequest<unknown>);
      if (!answer) return fake.generate(req);
      req.onUsage?.({ model: req.model, inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 });
      const a = answer(req as AiRequest<unknown>);
      if (a === undefined) return fake.generate(req);
      return req.schema.parse(a);
    },
  };
  return { client, calls };
}

const deps = (client: AiClient | null = ai.client): MeetingAiDeps => ({ db, api: client, cli: null, collab: env.handle, mapWrites });

beforeEach(async () => {
  process.env.MEETINGS_ENABLED = "1";
  delete process.env.STT_FAKE;
  db = await createTestDb();
  const auth = createAuth(db, { secret: TEST_SECRET, baseURL: "http://localhost:9194" });
  hoisted.rt = { events: new EventEmitter() };
  ({ owner, viewer, projectId } = await meetingFixture(db));
  env = await startCollab({ db, auth });
  mapWrites = createKeyedQueue();
  ai = recording();
  sttKicks = [];
  Object.assign(hoisted.rt, {
    db,
    collab: env.handle,
    onRecordingFinished: (id: string) => sttKicks.push(id),
    onReorganize: (id: string, scope: "all" | "map") => void reorganizeMeeting(deps(), id, scope),
  });
});

afterEach(async () => {
  for (const off of unsubs.splice(0)) off();
  await env.close();
});

const features = (calls = ai.calls) => calls.map((c) => c.feature);
const completeCalls = (calls = ai.calls) => calls.filter((c) => c.feature === "meeting_complete");

async function mapIdOf(id: string): Promise<string> {
  const [m] = await db.select({ mapId: meeting.mapId }).from(meeting).where(eq(meeting.id, id));
  return m.mapId!;
}

async function liveDoc(mapId: string): Promise<Y.Doc> {
  const state = env.handle.getLiveState(mapId) ?? (await db.select({ ydoc: map.ydoc }).from(map).where(eq(map.id, mapId)))[0].ydoc!;
  const d = new Y.Doc();
  Y.applyUpdate(d, state);
  return d;
}

type Shape = Map<string, { text: string; parentId: string | null }>;
function shapeOf(doc: Y.Doc): Shape {
  const out: Shape = new Map();
  for (const [id, m] of (doc.getMap("nodes") as Y.Map<Y.Map<unknown>>).entries()) {
    out.set(id, { text: String(m.get("text")), parentId: (m.get("parentId") as string | null) ?? null });
  }
  return out;
}
const texts = (doc: Y.Doc) => [...shapeOf(doc).values()].map((n) => n.text);
const nodeByText = (doc: Y.Doc, text: string) =>
  [...(doc.getMap("nodes") as Y.Map<Y.Map<unknown>>).values()].find((m) => m.get("text") === text);

async function versions(mapId: string) {
  return db.select().from(mapVersion).where(and(eq(mapVersion.mapId, mapId), eq(mapVersion.label, COMPLETION_VERSION_LABEL)));
}
function docOf(snapshot: Uint8Array): Y.Doc {
  const d = new Y.Doc();
  Y.applyUpdate(d, new Uint8Array(snapshot));
  return d;
}

/** A finished meeting whose final segments carry a speaker (the fake final adds `화자1 발언`, an (ai) branch). */
async function doneMeeting(o: { mapMode?: "auto" | "manual"; speaker?: number | null } = {}) {
  const id = await newMeeting(db, owner, projectId, { status: "done", mapMode: o.mapMode });
  const sp = o.speaker === undefined ? 0 : o.speaker;
  await setFinals(db, id, [[0, 5_000, "테스트 문장 하나", sp], [5_000, 9_000, "다음 주 화요일까지 보고서", sp]]);
  return id;
}

async function rootOf(mapId: string) {
  return [...((await liveDoc(mapId)).getMap("nodes") as Y.Map<Y.Map<unknown>>).values()].find((n) => !n.get("parentId"))!.get("id") as string;
}

/** Adds a node under the root as `actor` (an editMap of a server-side actor). */
async function addAs(mapId: string, actor: string, text: string, extra: Record<string, unknown> = {}) {
  const parentId = await rootOf(mapId);
  const id = crypto.randomUUID();
  await env.handle.editMap(mapId, { userId: actor, kind: "ai" }, (doc) => {
    const m = new Y.Map<unknown>();
    const keys = { id, parentId, text, order: 99, collapsed: false, color: null, emoji: null, note: "", ...extra };
    for (const [k, v] of Object.entries(keys)) m.set(k, v);
    (doc.getMap("nodes") as Y.Map<Y.Map<unknown>>).set(id, m);
  });
  return id;
}

async function statusOf(id: string) {
  const [m] = await db.select({ status: meeting.status, error: meeting.error }).from(meeting).where(eq(meeting.id, id));
  return m;
}

describe("map completion (2단계)", () => {
  it("first final runs completion once; version saved first; banner state stored", async () => {
    const id = await doneMeeting();
    const events: MeetingEvent[] = [];
    unsubs.push(subscribe(id, (e) => events.push(e)));
    await generateFinalReport(deps(), id);
    expect(completeCalls()).toHaveLength(1);
    expect(features()).toEqual(["meeting_final", "meeting_complete"]);
    const logs = await db.select().from(aiCallLog).where(eq(aiCallLog.feature, "meeting_complete"));
    expect(logs).toHaveLength(1);
    expect(logs[0].userId).toBe(owner.id);
    const mapId = await mapIdOf(id);
    const [v] = await versions(mapId);
    expect(v.createdBy).toBe(MEETING_AI_USER_ID);
    const before = texts(docOf(v.snapshot));
    expect(before).toContain("화자1 발언");
    expect(before).not.toContain("테스트 분류");
    const now = await liveDoc(mapId);
    const cat = nodeByText(now, "테스트 분류")!;
    expect(nodeByText(now, "화자1 발언")!.get("parentId")).toBe(cat.get("id"));
    const rep = await reportOf(db, id);
    expect(rep.completion).toMatchObject({ state: "done", versionId: v.id, categories: 1, moved: 1, merged: 0, renamed: 0 });
    expect(rep.completionRanAt).toBeInstanceOf(Date);
    expect(events.some((e) => e.type === "completion" && e.completion.state === "done")).toBe(true);
    // the detail carries it for the banner
    expect((await getMeetingDetail(db, owner, id)).report?.completion).toMatchObject({ state: "done", versionId: v.id });
  });

  it("R9: the version holds unsaved live edits", async () => {
    const id = await doneMeeting();
    const mapId = (await ensureMeetingMap(db, id))!;
    const c = env.connect(signCollabToken(TEST_SECRET, owner.id), mapId);
    const nodes = c.doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
    await waitFor(() => nodes.size > 0, 8000, "client synced");
    ai = recording((req) => {
      if (req.feature !== "meeting_complete") return undefined;
      // a person types a branch while the completion call runs (live doc only, not yet stored)
      const parentId = [...nodes.values()].find((n) => !n.get("parentId"))!.get("id");
      c.doc.transact(() => {
        const m = new Y.Map<unknown>();
        for (const [k, v] of Object.entries({ id: "live-1", parentId, text: "방금 쓴 가지", order: 50, collapsed: false, color: null, note: "" })) m.set(k, v);
        nodes.set("live-1", m);
      });
      return undefined;
    });
    // the answer is given after the edit reached the server
    const inner = ai.client;
    ai.client = {
      async generate<T>(req: AiRequest<T>): Promise<T> {
        const out = await inner.generate(req);
        if (req.feature === "meeting_complete") await waitFor(() => texts(docOf(env.handle.getLiveState(mapId)!)).includes("방금 쓴 가지"), 8000, "live edit");
        return out;
      },
    };
    await generateFinalReport(deps(), id);
    const [v] = await versions(mapId);
    expect(texts(docOf(v.snapshot))).toContain("방금 쓴 가지");
  });

  it("undo restores the pre-completion map exactly", async () => {
    const id = await doneMeeting();
    const mapId = (await ensureMeetingMap(db, id))!;
    const human = await addAs(mapId, owner.id, "사람 가지");
    await db.insert(comment).values({ mapId, nodeId: human, userId: owner.id, body: "메모" });
    await generateFinalReport(deps(), id);
    const [v] = await versions(mapId);
    const want = shapeOf(docOf(v.snapshot));
    const comments = await db.select().from(comment).where(eq(comment.mapId, mapId));
    await restoreVersion(db, env.handle, owner.id, v.id);
    expect(shapeOf(await liveDoc(mapId))).toEqual(want);
    expect(await db.select().from(comment).where(eq(comment.mapId, mapId))).toEqual(comments);
  });

  it("R2: re-STT, boot requeue and a second final never re-run completion or reapply 1단계 deltas", async () => {
    const id = await doneMeeting();
    await generateFinalReport(deps(), id);
    const mapId = await mapIdOf(id);
    const shape = shapeOf(await liveDoc(mapId));
    ai = recording((req) => ({
      report: { summary: ["다른 요약"], decisions: [], todos: [] },
      review: [],
      schedules: [],
      terms: [],
      delta: { ...EMPTY_DELTA, add: [{ ref: "n", parent: [...shape.keys()][0], text: "새 가지", lines: { from: 1, to: 1 } }] },
      ...(req.feature === "meeting_complete" ? NO_OPS : {}),
    }));
    await setFinals(db, id, [[0, 5_000, "완전히 다른 내용", 0]]);
    await generateFinalReport(deps(), id); // re-STT
    await setFinals(db, id, [[0, 5_000, "또 다른 내용", 0]]);
    await generateFinalReport(deps(), id); // boot requeue / late audio
    expect(features()).toEqual(["meeting_final", "meeting_final"]);
    expect(texts(await liveDoc(mapId))).not.toContain("새 가지");
    expect(await claimCompletion(db, id)).toBe(false);
    expect(await versions(mapId)).toHaveLength(1);
  });

  it("R2: a meeting finalized before this task (final set, completion_ran_at null) gets no completion on re-STT", async () => {
    const id = await doneMeeting();
    const mapId = (await ensureMeetingMap(db, id))!;
    await addAs(mapId, MEETING_AI_USER_ID, "예전 가지");
    await saveFinal(db, id, { summary: ["예전 요약"], decisions: [], todos: [] }, [], "old-hash");
    await generateFinalReport(deps(), id);
    expect(features()).toEqual(["meeting_final"]);
    const rep = await reportOf(db, id);
    expect(rep.completion).toBeNull();
    expect(rep.completionRanAt).toBeNull();
    // and no 1단계 delta either: the fake's `화자1 발언` is not added
    expect(texts(await liveDoc(mapId))).not.toContain("화자1 발언");
  });

  it("manual meeting gets completion but no 1단계 delta", async () => {
    const id = await doneMeeting({ mapMode: "manual" });
    const mapId = (await ensureMeetingMap(db, id))!;
    await addAs(mapId, owner.id, "사람 가지");
    await generateFinalReport(deps(), id);
    const doc = await liveDoc(mapId);
    expect(texts(doc)).not.toContain("화자1 발언");
    expect(texts(doc)).toContain("테스트 분류");
    expect((await reportOf(db, id)).completion).toMatchObject({ state: "done", categories: 1, moved: 0 });
  });

  it("empty or deleted map: no completion call, completion skipped (no banner, no 다시 시도)", async () => {
    // root only (no speaker: the fake final adds nothing)
    const a = await doneMeeting({ speaker: null });
    await generateFinalReport(deps(), a);
    expect(completeCalls()).toHaveLength(0);
    expect((await reportOf(db, a)).completion).toMatchObject({ state: "skipped" });
    expect((await getMeetingDetail(db, owner, a)).report?.completion).toMatchObject({ state: "skipped" });
    // a deleted map
    const b = await doneMeeting();
    const mapId = (await ensureMeetingMap(db, b))!;
    await addAs(mapId, owner.id, "사람 가지");
    await db.update(map).set({ deletedAt: new Date() }).where(eq(map.id, mapId));
    await generateFinalReport(deps(), b);
    expect(completeCalls()).toHaveLength(0);
    expect((await reportOf(db, b)).completion).toMatchObject({ state: "skipped" });
  });

  it("a map moved to another project is not touched", async () => {
    const id = await doneMeeting();
    const mapId = (await ensureMeetingMap(db, id))!;
    await addAs(mapId, owner.id, "사람 가지");
    const other = (await createProjectFor(db, owner.id, "Q")).id;
    await db.update(map).set({ projectId: other }).where(eq(map.id, mapId));
    await generateFinalReport(deps(), id);
    expect(completeCalls()).toHaveLength(0);
    const t = texts(await liveDoc(mapId));
    expect(t).not.toContain("테스트 분류");
    // final review Minor 5: nor the first final's delta (the outline is not read, nothing is written)
    expect(t).not.toContain("화자1 발언");
    expect(completeCalls()).toHaveLength(0);
    expect(ai.calls.find((c) => c.feature === "meeting_final")!.prompt).not.toContain("사람 가지");
    expect(await versions(mapId)).toHaveLength(0);
  });

  it("AI failure: report stays, completion failed; 다시 시도 (scope map) succeeds and counts one attempt", async () => {
    const id = await doneMeeting();
    ai = recording((req) => {
      if (req.feature === "meeting_complete") throw new Error("model down");
      return undefined;
    });
    await generateFinalReport(deps(), id);
    let rep = await reportOf(db, id);
    expect(rep.final?.summary).toEqual(["테스트 최종 요약"]);
    expect(rep.completion).toMatchObject({ state: "failed" });
    const mapId = await mapIdOf(id);
    expect(texts(await liveDoc(mapId))).not.toContain("테스트 분류");
    expect(await versions(mapId)).toHaveLength(0);
    const runs = rep.finalRuns;
    // 다시 시도
    ai = recording();
    await requestReorganize(db, owner, id, "map");
    expect((await statusOf(id)).status).toBe("reporting");
    await waitFor(async () => (await statusOf(id)).status === "done", 8000, "done");
    expect(features()).toEqual(["meeting_complete"]);
    rep = await reportOf(db, id);
    expect(rep.completion).toMatchObject({ state: "done", categories: 1, moved: 1 });
    expect(rep.finalRuns).toBe(runs + 1);
    expect((await statusOf(id)).error).toBeNull();
    // scope map again: the completion is not failed any more
    await expect(requestReorganize(db, owner, id, "map")).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("the creator's meeting bundle off: requestReorganize (map and all) answers FEATURE_OFF and changes nothing", async () => {
    const id = await doneMeeting();
    ai = recording((req) => {
      if (req.feature === "meeting_complete") throw new Error("model down");
      return undefined;
    });
    await generateFinalReport(deps(), id);
    // eligible for both scopes: the completion failed and a material was added since the final
    await addMaterial(db, { api: null, cli: null }, owner, id, { name: "자료.md", bytes: new TextEncoder().encode("# 기획 자료") });
    await db.update(meeting).set({ error: "이전 오류" }).where(eq(meeting.id, id));
    const before = await reportOf(db, id);
    ai = recording();
    await grantFeatures(db, owner.id, { meeting: false });
    for (const scope of ["map", "all"] as const) {
      await expect(requestReorganize(db, owner, id, scope)).rejects.toMatchObject({ code: "FEATURE_OFF", message: FEATURE_OFF_MESSAGES.meeting });
    }
    const after = await reportOf(db, id);
    expect(await statusOf(id)).toMatchObject({ status: "done", error: "이전 오류" });
    expect(after.finalRuns).toBe(before.finalRuns);
    expect(after.completion).toEqual(before.completion);
    expect(features()).toEqual([]);
    // switched back on: allowed again
    await grantFeatures(db, owner.id, { meeting: true });
    await requestReorganize(db, owner, id, "map");
    await waitFor(async () => (await statusOf(id)).status === "done", 8000, "done");
  });

  it("a scripted final-shaped answer to the completion ends failed and leaves the map", async () => {
    const id = await doneMeeting();
    ai = recording((req) => (req.feature === "meeting_complete" ? { report: { summary: [], decisions: [], todos: [] }, review: [], delta: EMPTY_DELTA } : undefined));
    await generateFinalReport(deps(), id);
    expect((await reportOf(db, id)).completion).toMatchObject({ state: "failed" });
    expect(texts(await liveDoc(await mapIdOf(id)))).toContain("화자1 발언");
  });

  it("no change at all: the version is dropped (versionId null)", async () => {
    const id = await doneMeeting();
    ai = recording((req) => (req.feature === "meeting_complete" ? NO_OPS : undefined));
    await generateFinalReport(deps(), id);
    expect((await reportOf(db, id)).completion).toMatchObject({ state: "done", versionId: null, categories: 0, moved: 0 });
    expect(await versions(await mapIdOf(id))).toHaveLength(0);
  });

  it("a reorder alone keeps the version (R-e)", async () => {
    const id = await doneMeeting();
    const mapId = (await ensureMeetingMap(db, id))!;
    const a = await addAs(mapId, owner.id, "가", { order: 1 });
    const b = await addAs(mapId, owner.id, "나", { order: 2 });
    ai = recording((req) => {
      if (req.feature !== "meeting_complete") return undefined;
      return { ...NO_OPS, reorder: [{ parent: (/^\[([^\]]+)\]/.exec(String(/<map>\n([\s\S]*?)\n<\/map>/.exec(req.prompt)?.[1]))?.[1]) ?? "", ids: [b, a] }] };
    });
    await generateFinalReport(deps(), id);
    const rep = await reportOf(db, id);
    expect(rep.completion).toMatchObject({ state: "done", categories: 0, moved: 0, merged: 0, renamed: 0, reordered: 1 });
    expect((rep.completion as { versionId: string | null }).versionId).not.toBeNull();
  });

  it("rename keeps the red flag through the stamper", async () => {
    const id = await doneMeeting();
    const mapId = (await ensureMeetingMap(db, id))!;
    const flagged = await addAs(mapId, MEETING_AI_USER_ID, "오토 다섯 번", { [FLAG_KEY]: { reason: "숫자 확인" } });
    const same = await addAs(mapId, MEETING_AI_USER_ID, "오토 5번 이야기");
    ai = recording((req) =>
      req.feature === "meeting_complete"
        ? { ...NO_OPS, merge: [{ keep: flagged, absorb: [same] }], rename: [{ id: flagged, seen: "오토 다섯 번", text: "오토 5번" }] }
        : undefined,
    );
    await generateFinalReport(deps(), id);
    const m = (await liveDoc(mapId)).getMap("nodes").get(flagged) as Y.Map<unknown>;
    expect(m.get("text")).toBe("오토 5번");
    expect(m.get(FLAG_KEY)).toEqual({ reason: "숫자 확인" });
    expect((await reportOf(db, id)).completion).toMatchObject({ renamed: 1 });
  });

  it("the completion prompt holds map, report, transcript and materials; a long transcript is left out", async () => {
    const id = await doneMeeting();
    await addMaterial(db, { api: null, cli: null }, owner, id, { name: "자료.md", bytes: new TextEncoder().encode("# 대시보드 기획\n") });
    await generateFinalReport(deps(), id);
    const p = completeCalls()[0].prompt;
    for (const tag of ["<map>", "<report>", "<transcript>", "<materials>"]) expect(p).toContain(tag);
    expect(p).toContain("대시보드 기획");
    expect(p).toContain("테스트 문장 하나");
    expect(completeCalls()[0].maxTokens).toBe(16_000);
    // long: omitted
    const long = await doneMeeting();
    await setFinals(db, long, Array.from({ length: 400 }, (_, i) => [i * 1000, i * 1000 + 900, `${"가".repeat(90)} ${i}`, 0] as [number, number, string, number]));
    await generateFinalReport(deps(), long);
    const q = completeCalls()[1].prompt;
    expect(q).not.toContain("<transcript>");
    expect(q).toContain("transcript omitted: use the report");
  });
});

describe("자료로 다시 정리 (reorganize)", () => {
  it("the creator's meeting bundle off: reorganize ends done with the FEATURE_OFF message, the attempt given back", async () => {
    const id = await doneMeeting();
    await generateFinalReport(deps(), id);
    const runs = (await reportOf(db, id)).finalRuns;
    await db.update(meeting).set({ status: "reporting" }).where(eq(meeting.id, id));
    await grantFeatures(db, owner.id, { meeting: false });
    ai = recording(() => {
      throw new Error("no model call expected");
    });
    await reorganizeMeeting(deps(), id, "all");
    const [m] = await db.select().from(meeting).where(eq(meeting.id, id));
    expect(m.status).toBe("done");
    expect(m.error).toBe(FEATURE_OFF_MESSAGES.meeting);
    expect((await reportOf(db, id)).finalRuns).toBe(runs);
    expect(features()).toEqual([]);
  });

  it("reorganize all applies no 1단계 delta", async () => {
    const id = await doneMeeting();
    await generateFinalReport(deps(), id);
    const mapId = await mapIdOf(id);
    const root = await rootOf(mapId);
    ai = recording((req) =>
      req.feature === "meeting_complete"
        ? { ...NO_OPS, addCategory: [{ ref: "x", parent: root, text: "두 번째 분류" }] }
        : {
            report: { summary: ["새 요약"], decisions: [], todos: [] },
            review: [],
            schedules: [],
            terms: [],
            delta: { ...EMPTY_DELTA, add: [{ ref: "n", parent: root, text: "새 가지", lines: { from: 1, to: 1 } }] },
          },
    );
    await reorganizeMeeting(deps(), id, "all");
    const t = texts(await liveDoc(mapId));
    expect(t).not.toContain("새 가지");
    expect(t).toContain("두 번째 분류");
    expect((await reportOf(db, id)).final?.summary).toEqual(["새 요약"]);
  });

  it("R-f: a done meeting with no stored final (report failed) gets no first-pass delta from 다시 정리", async () => {
    const id = await doneMeeting();
    const mapId = (await ensureMeetingMap(db, id))!;
    const root = await rootOf(mapId);
    await addAs(mapId, owner.id, "사람 가지");
    ai = recording((req) =>
      req.feature === "meeting_complete"
        ? NO_OPS
        : {
            report: { summary: ["새 요약"], decisions: [], todos: [] },
            review: [],
            schedules: [],
            terms: [],
            delta: { ...EMPTY_DELTA, add: [{ ref: "n", parent: root, text: "새 가지", lines: { from: 1, to: 1 } }] },
          },
    );
    await reorganizeMeeting(deps(), id, "all");
    expect(texts(await liveDoc(mapId))).not.toContain("새 가지");
    expect(features()).toEqual(["meeting_final", "meeting_complete"]);
  });

  it("reorganize all: no STT job, uses the stored edited transcript, keeps decisions, new version saved, counted once", async () => {
    const id = await doneMeeting();
    await generateFinalReport(deps(), id);
    const mapId = await mapIdOf(id);
    let rep = await reportOf(db, id);
    const fix = rep.review.find((r) => r.kind === "fix")!;
    await applyReview(db, owner, id, fix.id, "accept");
    const sched = rep.schedules[0];
    await approveSchedule(db, owner, id, sched.id, { title: sched.title, startDate: sched.startDate, endDate: sched.endDate });
    await addMaterial(db, { api: null, cli: null }, owner, id, { name: "자료.md", bytes: new TextEncoder().encode("# 대시보드 기획\n") });
    expect((await getMeetingDetail(db, owner, id)).materialsChanged).toBe(true);
    rep = await reportOf(db, id);
    const decided = { review: rep.review.filter((r) => r.state !== "open"), schedules: rep.schedules.filter((s) => s.state !== "open") };
    const runs = rep.finalRuns;

    ai = recording();
    await requestReorganize(db, owner, id, "all");
    await waitFor(async () => (await statusOf(id)).status === "done", 8000, "done");
    expect(sttKicks).toEqual([]);
    expect(features()).toEqual(["meeting_final", "meeting_complete"]);
    const finalPrompt = ai.calls[0].prompt;
    expect(finalPrompt).toContain(fix.suggestion!);
    expect(finalPrompt).toContain("<materials>");
    rep = await reportOf(db, id);
    expect(rep.review.filter((r) => r.state !== "open")).toEqual(decided.review);
    expect(rep.schedules.filter((s) => s.state !== "open")).toEqual(decided.schedules);
    expect(rep.finalRuns).toBe(runs + 1);
    expect(await versions(mapId)).toHaveLength(2);
    expect((await getMeetingDetail(db, owner, id)).materialsChanged).toBe(false);
    expect((await statusOf(id)).error).toBeNull();
  });

  it("past the attempt bound: done with the limit message, no call", async () => {
    const id = await doneMeeting();
    await generateFinalReport(deps(), id);
    await db.update(meetingReport).set({ finalRuns: 5 }).where(eq(meetingReport.meetingId, id));
    await addMaterial(db, { api: null, cli: null }, owner, id, { name: "자료.md", bytes: new TextEncoder().encode("# 대시보드 기획\n") });
    ai = recording();
    // final review Minor 10: the page is told (no button) and the request is refused
    expect((await getMeetingDetail(db, owner, id)).attemptsLeft).toBe(0);
    await expect(requestReorganize(db, owner, id, "all")).rejects.toMatchObject({ code: "CONFLICT", message: "보고서를 다시 만들 수 있는 횟수를 모두 썼어요" });
    expect((await statusOf(id)).status).toBe("done");
    // a run that still gets there (a request made just before the bound): done with the limit message, no call
    await db.update(meeting).set({ status: "reporting" }).where(eq(meeting.id, id));
    await reorganizeMeeting(deps(), id, "all");
    expect(ai.calls).toHaveLength(0);
    expect((await statusOf(id)).error).toBe("보고서를 다시 만들 수 있는 횟수를 모두 썼어요");
  });

  it("a model error in 1단계 ends done with the failure message; the stored report stays", async () => {
    const id = await doneMeeting();
    await generateFinalReport(deps(), id);
    await addMaterial(db, { api: null, cli: null }, owner, id, { name: "자료.md", bytes: new TextEncoder().encode("# 대시보드 기획\n") });
    ai = recording(() => {
      throw new Error("model down");
    });
    await requestReorganize(db, owner, id, "all");
    await waitFor(async () => (await statusOf(id)).status === "done", 8000, "done");
    expect((await statusOf(id)).error).toBe("보고서를 만들지 못했어요");
    expect((await reportOf(db, id)).final?.summary).toEqual(["테스트 최종 요약"]);
  });

  it("requestReorganize rejects when not done; viewer FORBIDDEN", async () => {
    const id = await doneMeeting();
    await generateFinalReport(deps(), id);
    await expect(requestReorganize(db, viewer, id, "all")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(requestReorganize(db, owner, id, "bogus" as never)).rejects.toMatchObject({ code: "VALIDATION" });
    // completion done: scope map is not offered
    await expect(requestReorganize(db, owner, id, "map")).rejects.toMatchObject({ code: "CONFLICT" });
    await db.update(meeting).set({ status: "reporting" }).where(eq(meeting.id, id));
    await expect(requestReorganize(db, owner, id, "all")).rejects.toMatchObject({ code: "CONFLICT", message: "지금은 다시 정리할 수 없어요" });
    expect(ai.calls.filter((c) => c.feature === "meeting_final")).toHaveLength(1);
  });

  it("scope all is refused unless the materials changed (S3)", async () => {
    const id = await doneMeeting();
    await generateFinalReport(deps(), id);
    await expect(requestReorganize(db, owner, id, "all")).rejects.toMatchObject({ code: "CONFLICT", message: "자료가 바뀌지 않아 다시 정리할 게 없어요" });
    expect((await statusOf(id)).status).toBe("done");
  });

  it("다시 시도 that reaches no model gives its attempt back: unbilled error, deleted map (review I-1, S8)", async () => {
    const id = await doneMeeting();
    ai = recording((req) => {
      if (req.feature === "meeting_complete") throw new Error("model down");
      return undefined;
    });
    await generateFinalReport(deps(), id);
    const runs = (await reportOf(db, id)).finalRuns;
    // no AI configured: AI_UNAVAILABLE before any model
    await reorganizeMeeting(deps(null), id, "map");
    let rep = await reportOf(db, id);
    expect(rep.finalRuns).toBe(runs);
    expect(rep.completion).toMatchObject({ state: "failed" });
    // the map is gone: nothing to do, no call; skipped, so 다시 시도 is not offered any more
    await db.update(map).set({ deletedAt: new Date() }).where(eq(map.id, await mapIdOf(id)));
    ai = recording();
    await reorganizeMeeting(deps(), id, "map");
    rep = await reportOf(db, id);
    expect(ai.calls).toHaveLength(0);
    expect(rep.finalRuns).toBe(runs);
    expect(rep.completion).toMatchObject({ state: "skipped" });
    await expect(requestReorganize(db, owner, id, "map")).rejects.toMatchObject({ code: "CONFLICT" });
    // a billed model failure keeps the attempt
    await db.update(map).set({ deletedAt: null }).where(eq(map.id, await mapIdOf(id)));
    ai = recording((req) => {
      if (req.feature === "meeting_complete") throw new Error("model down");
      return undefined;
    });
    await reorganizeMeeting(deps(), id, "map");
    expect((await reportOf(db, id)).finalRuns).toBe(runs + 1);
  });

  it("claimed but never saved (restart between claim and save): shown failed, 다시 시도 runs it (S1)", async () => {
    const id = await doneMeeting();
    await generateFinalReport(deps(), id);
    await db.update(meetingReport).set({ completion: null }).where(eq(meetingReport.meetingId, id));
    expect((await getMeetingDetail(db, owner, id)).report?.completion).toMatchObject({ state: "failed" });
    ai = recording((req) => (req.feature === "meeting_complete" ? NO_OPS : undefined));
    await requestReorganize(db, owner, id, "map");
    await waitFor(async () => (await statusOf(id)).status === "done", 8000, "done");
    expect(features()).toEqual(["meeting_complete"]);
    expect((await reportOf(db, id)).completion).toMatchObject({ state: "done" });
  });

  it("requestReorganize marks the completion running (the page sees the state before it); the end restores it when nothing ran (S2)", async () => {
    const id = await doneMeeting();
    ai = recording((req) => {
      if (req.feature === "meeting_complete") throw new Error("model down");
      return undefined;
    });
    await generateFinalReport(deps(), id);
    const failed = (await reportOf(db, id)).completion;
    // the hook does not run yet: what a restart would find
    const run = hoisted.rt.onReorganize;
    let started: (() => void) | null = null;
    hoisted.rt.onReorganize = (mid: string, scope: "all" | "map") => {
      started = () => void reorganizeMeeting(deps(), mid, scope);
    };
    await requestReorganize(db, owner, id, "map");
    expect((await reportOf(db, id)).completion).toMatchObject({ state: "running", prev: failed });
    expect((await getMeetingDetail(db, owner, id)).report?.completion).toEqual(failed);
    // past the attempt bound: no call, the stored state goes back to what it was
    await db.update(meetingReport).set({ finalRuns: 5 }).where(eq(meetingReport.meetingId, id));
    started!();
    await waitFor(async () => (await statusOf(id)).status === "done", 8000, "done");
    expect((await reportOf(db, id)).completion).toEqual(failed);
    hoisted.rt.onReorganize = run;
  });

  it("an error after the apply (the store) saves done with the version; one before it removes the version (S5)", async () => {
    const id = await doneMeeting();
    const real = env.handle;
    // armed by the completion call: the 1단계 delta's write before it goes through
    let armed = false;
    ai = recording((req) => {
      if (req.feature === "meeting_complete") armed = true;
      return undefined;
    });
    const after = Object.assign(Object.create(real), {
      editMap: async (...a: Parameters<typeof real.editMap>) => {
        await real.editMap(...a);
        if (armed) throw new Error("store down");
      },
    }) as typeof real;
    await generateFinalReport({ ...deps(), collab: after }, id);
    const mapId = await mapIdOf(id);
    const [v] = await versions(mapId);
    expect(v).toBeDefined();
    expect((await reportOf(db, id)).completion).toMatchObject({ state: "done", versionId: v.id, categories: 1 });

    const id2 = await doneMeeting();
    armed = false;
    const before = Object.assign(Object.create(real), {
      editMap: async (...a: Parameters<typeof real.editMap>) => {
        if (armed) throw new Error("doc not loaded");
        await real.editMap(...a);
      },
    }) as typeof real;
    await generateFinalReport({ ...deps(), collab: before }, id2);
    expect(await versions(await mapIdOf(id2))).toHaveLength(0);
    expect((await reportOf(db, id2)).completion).toMatchObject({ state: "failed" });
  });

  it("a failed save of the outcome is tried again, never turned into failed (S5)", async () => {
    const id = await doneMeeting();
    let failures = 1;
    const flaky = new Proxy(db, {
      get(target, key, recv) {
        if (key === "update") {
          return (table: unknown) => {
            const b = target.update(table as typeof meetingReport);
            if (table !== meetingReport) return b;
            return new Proxy(b, {
              get(bt, bk) {
                if (bk === "set") {
                  return (v: Record<string, unknown>) => {
                    // only the outcome save writes `completion` as SQL
                    if ("completion" in v && v.completion && typeof v.completion === "object" && !("state" in v.completion) && failures > 0) {
                      failures--;
                      throw new Error("db down");
                    }
                    return bt.set(v as never);
                  };
                }
                const val = Reflect.get(bt, bk);
                return typeof val === "function" ? val.bind(bt) : val;
              },
            });
          };
        }
        const val = Reflect.get(target, key, recv);
        return typeof val === "function" ? val.bind(target) : val;
      },
    }) as DB;
    await generateFinalReport({ ...deps(), db: flaky }, id);
    expect(failures).toBe(0);
    expect((await reportOf(db, id)).completion).toMatchObject({ state: "done", categories: 1 });
  });

  it("되돌리기 is recorded: undone stays after a reload; another version or a viewer is refused (S7)", async () => {
    const id = await doneMeeting();
    const events: MeetingEvent[] = [];
    unsubs.push(subscribe(id, (e) => events.push(e)));
    await generateFinalReport(deps(), id);
    const [v] = await versions(await mapIdOf(id));
    await restoreVersion(db, env.handle, owner.id, v.id);
    await expect(markCompletionUndone(db, viewer, id, v.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(markCompletionUndone(db, owner, id, "other")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await markCompletionUndone(db, owner, id, v.id);
    expect((await getMeetingDetail(db, owner, id)).report?.completion).toMatchObject({ state: "done", versionId: v.id, undone: true });
    expect(events.some((e) => e.type === "completion" && e.completion.state === "done" && e.completion.undone)).toBe(true);
  });

  it("an empty first final (no segments) is not the first final: a later real transcript gets the delta and the completion (S6)", async () => {
    const id = await newMeeting(db, owner, projectId, { status: "done" });
    await generateFinalReport(deps(), id);
    expect(ai.calls).toHaveLength(0);
    await setFinals(db, id, [[0, 5_000, "테스트 문장 하나", 0]]);
    await generateFinalReport(deps(), id);
    expect(features()).toEqual(["meeting_final", "meeting_complete"]);
    const t = texts(await liveDoc(await mapIdOf(id)));
    expect(t).toContain("화자1 발언");
    expect(t).toContain("테스트 분류");
  });

  it("the claim is saved with the first final report (final review Minor 2: no gap a crash could fall into)", async () => {
    const id = await doneMeeting();
    // a db whose own (non-transaction) write of the claim fails: only a claim inside the save transaction gets through
    const strict = new Proxy(db, {
      get(target, key, recv) {
        if (key === "update") {
          return (table: unknown) => {
            const b = target.update(table as typeof meetingReport);
            if (table !== meetingReport) return b;
            return new Proxy(b, {
              get(bt, bk) {
                if (bk === "set") {
                  return (v: Record<string, unknown>) => {
                    if ("completionRanAt" in v) throw new Error("claim outside the save");
                    return bt.set(v as never);
                  };
                }
                const val = Reflect.get(bt, bk);
                return typeof val === "function" ? val.bind(bt) : val;
              },
            });
          };
        }
        const val = Reflect.get(target, key, recv);
        return typeof val === "function" ? val.bind(target) : val;
      },
    }) as DB;
    await generateFinalReport({ ...deps(), db: strict }, id);
    const rep = await reportOf(db, id);
    expect(rep.completionRanAt).toBeInstanceOf(Date);
    expect(rep.completion).toMatchObject({ state: "done" });
  });

  it("reorganize over a stored final with no segments leaves completion_ran_at unset (final review Minor 3)", async () => {
    const id = await newMeeting(db, owner, projectId, { status: "done" });
    await generateFinalReport(deps(), id);
    await addMaterial(db, { api: null, cli: null }, owner, id, { name: "자료.md", bytes: new TextEncoder().encode("# 대시보드 기획\n") });
    await requestReorganize(db, owner, id, "all");
    await waitFor(async () => (await statusOf(id)).status === "done", 8000, "done");
    expect((await reportOf(db, id)).completionRanAt).toBeNull();
    // its first real transcript still gets the first pass
    await setFinals(db, id, [[0, 5_000, "테스트 문장 하나", 0]]);
    ai = recording();
    await generateFinalReport(deps(), id);
    expect(features()).toEqual(["meeting_final", "meeting_complete"]);
  });

  it("a failed 1단계 in a reorganize shows only the report error, no 맵 정리 실패 (final review Minor 4)", async () => {
    const id = await doneMeeting();
    const mapId = (await ensureMeetingMap(db, id))!;
    await addAs(mapId, owner.id, "사람 가지");
    // a report made before the completion existed: no completion state, no claim
    await saveFinal(db, id, { summary: ["예전 요약"], decisions: [], todos: [] }, [], "old-hash");
    await addMaterial(db, { api: null, cli: null }, owner, id, { name: "자료.md", bytes: new TextEncoder().encode("# 대시보드 기획\n") });
    ai = recording(() => {
      throw new Error("model down");
    });
    await requestReorganize(db, owner, id, "all");
    await waitFor(async () => (await statusOf(id)).status === "done", 8000, "done");
    expect((await statusOf(id)).error).toBe("보고서를 만들지 못했어요");
    expect((await reportOf(db, id)).completionRanAt).toBeNull();
    expect((await getMeetingDetail(db, owner, id)).report?.completion).toBeNull();
  });

  it("a restore of the completion's version from the map's version list also records 되돌리기 (final review Minor 8)", async () => {
    const id = await doneMeeting();
    await generateFinalReport(deps(), id);
    const [v] = await versions(await mapIdOf(id));
    await restoreVersion(db, env.handle, owner.id, v.id);
    expect((await reportOf(db, id)).completion).toMatchObject({ state: "done", versionId: v.id, undone: true });
  });

  it("seam: a manual meeting through 「자료로 다시 정리」: report again, no delta, the completion runs (final review Minor 13)", async () => {
    const id = await doneMeeting({ mapMode: "manual" });
    const mapId = (await ensureMeetingMap(db, id))!;
    const root = await rootOf(mapId);
    await addAs(mapId, owner.id, "사람 가지");
    await generateFinalReport(deps(), id);
    await addMaterial(db, { api: null, cli: null }, owner, id, { name: "자료.md", bytes: new TextEncoder().encode("# 대시보드 기획\n") });
    ai = recording((req) =>
      req.feature === "meeting_complete"
        ? { ...NO_OPS, addCategory: [{ ref: "x", parent: root, text: "자료 분류" }] }
        : {
            report: { summary: ["자료로 다시 만든 요약"], decisions: [], todos: [] },
            review: [],
            schedules: [],
            terms: [],
            delta: { ...EMPTY_DELTA, add: [{ ref: "n", parent: root, text: "새 가지", lines: { from: 1, to: 1 } }] },
          },
    );
    await requestReorganize(db, owner, id, "all");
    await waitFor(async () => (await statusOf(id)).status === "done", 8000, "done");
    expect(features()).toEqual(["meeting_final", "meeting_complete"]);
    const t = texts(await liveDoc(mapId));
    expect(t).not.toContain("새 가지");
    expect(t).toContain("자료 분류");
    expect(t).toContain("사람 가지");
    expect((await reportOf(db, id)).final?.summary).toEqual(["자료로 다시 만든 요약"]);
  });

  it("undo when the version or map is gone", async () => {
    const id = await doneMeeting();
    await generateFinalReport(deps(), id);
    const mapId = await mapIdOf(id);
    const [v] = await versions(mapId);
    await db.update(map).set({ deletedAt: new Date() }).where(eq(map.id, mapId));
    await expect(restoreVersion(db, env.handle, owner.id, v.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await db.update(map).set({ deletedAt: null }).where(eq(map.id, mapId));
    await db.delete(mapVersion).where(eq(mapVersion.id, v.id));
    await expect(restoreVersion(db, env.handle, owner.id, v.id)).rejects.toMatchObject({ code: "NOT_FOUND", message: "버전을 찾을 수 없습니다" });
  });
});
