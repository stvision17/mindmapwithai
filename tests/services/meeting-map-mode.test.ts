import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as Y from "yjs";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { map, meeting, meetingSegment } from "@/server/db/schema";
import { createAuth } from "@/server/auth/auth";
import { createFakeAiClient } from "@/server/ai/fake";
import type { AiClient, AiRequest } from "@/server/ai/client";
import { MEETING_FINAL_NO_MAP_SYSTEM, MEETING_INTERIM_REPORT_SYSTEM, SYSTEM_PROMPTS } from "@/server/ai/branch";
import { getTree, type TreeNode } from "@/lib/mindmap/doc";
import { createKeyedQueue } from "@/server/mcp/handler";
import type { CollabHandle } from "@/server/runtime";
import { generateFinalReport, generateInterimReport, type MeetingAiDeps } from "@/server/meetings/ai";
import { subscribe, type MeetingEvent } from "@/server/meetings/events";
import { ensureMeetingMap } from "@/server/meetings/map";
import { createMeeting, getMeetingDetail, setManualMapMode } from "@/server/meetings/service";
import { createTestDb } from "../helpers/testDb";
import { TEST_SECRET, startCollab, type CollabTestEnv } from "../helpers/collab";
import { blocking, finals, meetingFixture, newMeeting, reportOf, setFinals } from "../helpers/meetings";

let db: DB;
let env: CollabTestEnv;
let owner: SessionUser;
let viewer: SessionUser;
let projectId: string;
const unsubs: (() => void)[] = [];

const EMPTY_DELTA = { add: [], rewrite: [], remove: [], flags: [] };
const REPORT = { summary: ["요약"], decisions: [], todos: [] };

beforeEach(async () => {
  delete process.env.STT_FAKE;
  db = await createTestDb();
  const auth = createAuth(db, { secret: TEST_SECRET, baseURL: "http://localhost:9194" });
  ({ owner, viewer, projectId } = await meetingFixture(db));
  env = await startCollab({ db, auth });
});

afterEach(async () => {
  for (const off of unsubs.splice(0)) off();
  await env.close();
});

const deps = (api: AiClient | null, collab: CollabHandle | null = env.handle): MeetingAiDeps => ({
  db, api, cli: null, collab, mapWrites: createKeyedQueue(),
});

/** Wraps an AiClient: records every request. */
function counted(inner: AiClient = createFakeAiClient()) {
  const calls: AiRequest<unknown>[] = [];
  const client: AiClient = {
    async generate<T>(req: AiRequest<T>): Promise<T> {
      calls.push(req as AiRequest<unknown>);
      return inner.generate(req);
    },
  };
  return { client, calls };
}

async function liveMeeting(o: { mapMode?: "auto" | "manual"; status?: "recording" | "done" } = {}) {
  const id = await newMeeting(db, owner, projectId, { status: o.status ?? "recording", mapMode: o.mapMode });
  const mapId = await ensureMeetingMap(db, id);
  if (!mapId) throw new Error("no map");
  return { id, mapId };
}

let liveSeq = 0;
async function addLive(id: string, parts: [number, number, string][]) {
  await db.insert(meetingSegment).values(
    parts.map(([startMs, endMs, text]) => ({ meetingId: id, kind: "live" as const, seq: liveSeq++, startMs, endMs, text })),
  );
}

async function liveDoc(mapId: string): Promise<Y.Doc> {
  const live = env.handle.getLiveState(mapId);
  const state = live ?? (await db.select({ ydoc: map.ydoc }).from(map).where(eq(map.id, mapId)))[0].ydoc!;
  const d = new Y.Doc();
  Y.applyUpdate(d, state);
  return d;
}
const flat = (t: TreeNode): TreeNode[] => [t, ...t.children.flatMap(flat)];
const texts = async (mapId: string) => flat(getTree(await liveDoc(mapId))).map((n) => n.text);

function events(id: string) {
  const list: MeetingEvent[] = [];
  unsubs.push(subscribe(id, (e) => void list.push(e)));
  return list;
}

describe("meeting map mode", () => {
  it("create stores mapMode; upload is always auto; bad value rejected", async () => {
    const base = { projectId, title: "회의", attendees: [] };
    expect((await createMeeting(db, owner, { ...base, source: "live" })).mapMode).toBe("auto");
    expect((await createMeeting(db, owner, { ...base, source: "live", mapMode: "manual" })).mapMode).toBe("manual");
    expect((await createMeeting(db, owner, { ...base, source: "upload", mapMode: "manual" })).mapMode).toBe("auto");
    await expect(createMeeting(db, owner, { ...base, source: "live", mapMode: "bogus" as never })).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("manual interim makes a report-only call and never writes the map", async () => {
    const { id, mapId } = await liveMeeting();
    await addLive(id, [[0, 40_000, "예산을 논의합시다"]]);
    const before = await texts(mapId);
    const ev = events(id);
    await setManualMapMode(db, owner, id);
    expect(ev).toContainEqual({ type: "mapMode", mapMode: "manual" });
    const ai = counted();
    const r = await generateInterimReport(deps(ai.client), id);
    expect(ai.calls).toHaveLength(1);
    expect(ai.calls[0].system).toBe(MEETING_INTERIM_REPORT_SYSTEM);
    expect(ai.calls[0].prompt).not.toContain("<map>");
    expect(ai.calls[0].system).not.toContain("<map>");
    expect(ai.calls[0].maxTokens).toBe(4000);
    expect(r?.map).toBeNull();
    expect(r?.report.summary.length).toBeGreaterThan(0);
    expect((await reportOf(db, id)).interim).toEqual(r!.report);
    expect(await texts(mapId)).toEqual(before);
  });

  it("a meeting created manual runs report-only from the start", async () => {
    const { id, mapId } = await liveMeeting({ mapMode: "manual" });
    await addLive(id, [[0, 40_000, "안건"]]);
    const ai = counted();
    await generateInterimReport(deps(ai.client), id);
    expect(ai.calls[0].system).toBe(MEETING_INTERIM_REPORT_SYSTEM);
    expect(await texts(mapId)).not.toContain("테스트 주제 1");
  });

  it("switch while an interim call is in flight drops its delta", async () => {
    const { id, mapId } = await liveMeeting();
    await addLive(id, [[0, 40_000, "안건"]]);
    const root = (await liveDoc(mapId)).getMap("meta").get("rootId") as string;
    const before = await texts(mapId);
    const ai = blocking(() => ({
      report: REPORT,
      delta: { ...EMPTY_DELTA, add: [{ ref: "a", parent: root, text: "늦은 가지", lines: { from: 1, to: 1 } }] },
    }));
    expect(ai.calls).toHaveLength(0);
    const run = generateInterimReport(deps(ai.client), id);
    await ai.started;
    expect(ai.calls[0].system).toBe(SYSTEM_PROMPTS.meeting_interim);
    await setManualMapMode(db, owner, id);
    ai.release();
    const r = await run;
    expect(r?.map).toBeNull();
    expect(await texts(mapId)).toEqual(before);
    expect((await reportOf(db, id)).interim).toEqual(REPORT);
  });

  it("manual final saves report, review and schedules but applies no delta", async () => {
    const { id, mapId } = await liveMeeting({ mapMode: "manual" });
    await db.update(meeting).set({ status: "done", startedAt: new Date("2026-12-02T01:00:00Z") }).where(eq(meeting.id, id));
    await setFinals(db, id, [[0, 5_000, "다음 주 화요일 출시 회의 합시다", 0], [5_000, 9_000, "정리해 주세요", 1]]);
    const before = await texts(mapId);
    const ai = counted();
    await generateFinalReport(deps(ai.client), id);
    expect(ai.calls).toHaveLength(1);
    expect(ai.calls[0].prompt).not.toContain("<map>");
    expect(ai.calls[0].prompt).not.toContain("empty delta");
    expect(ai.calls[0].system).toBe(MEETING_FINAL_NO_MAP_SYSTEM);
    expect(MEETING_FINAL_NO_MAP_SYSTEM).not.toContain("<map>");
    const rep = await reportOf(db, id);
    expect(rep.final?.summary.length).toBeGreaterThan(0);
    expect(rep.review.length).toBeGreaterThan(0);
    expect(rep.schedules.length).toBeGreaterThan(0);
    expect(await texts(mapId)).toEqual(before);
    expect((await finals(db, id)).length).toBe(2);
  });

  it("auto final still applies its delta", async () => {
    const { id, mapId } = await liveMeeting();
    await addLive(id, [[0, 40_000, "안건"]]);
    await generateInterimReport(deps(createFakeAiClient()), id);
    expect(await texts(mapId)).toContain("테스트 주제 1");
    await db.update(meeting).set({ status: "done" }).where(eq(meeting.id, id));
    await setFinals(db, id, [[0, 5_000, "안건 논의", 0]]);
    const ai = counted();
    await generateFinalReport(deps(ai.client), id);
    expect(ai.calls[0].system).toBe(SYSTEM_PROMPTS.meeting_final);
    expect(ai.calls[0].prompt).toContain("<map>");
    expect(await texts(mapId)).toContain("테스트 주제 1 (정리)");
  });

  it("R4: deleted map cannot switch", async () => {
    const { id, mapId } = await liveMeeting();
    expect((await getMeetingDetail(db, owner, id)).mapGone).toBe(false);
    await db.update(map).set({ deletedAt: new Date() }).where(eq(map.id, mapId));
    await expect(setManualMapMode(db, owner, id)).rejects.toMatchObject({
      code: "CONFLICT", message: "회의 맵이 지워져서 직접 정리로 바꿀 수 없어요",
    });
    const d = await getMeetingDetail(db, owner, id);
    expect(d.mapGone).toBe(true);
    expect(d.meeting.mapMode).toBe("auto");
  });

  it("a meeting whose map was never created answers with its own message", async () => {
    const id = await newMeeting(db, owner, projectId, { status: "recording" });
    await expect(setManualMapMode(db, owner, id)).rejects.toMatchObject({
      code: "CONFLICT", message: "회의 맵이 아직 없어서 직접 정리로 바꿀 수 없어요",
    });
  });

  it("viewer cannot switch; done or upload meeting cannot switch; already manual is a no-op", async () => {
    const { id } = await liveMeeting();
    await expect(setManualMapMode(db, viewer, id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const done = await liveMeeting({ status: "done" });
    await expect(setManualMapMode(db, owner, done.id)).rejects.toMatchObject({ code: "CONFLICT", message: "지금은 바꿀 수 없어요" });
    const up = await newMeeting(db, owner, projectId, { source: "upload", status: "recording" });
    await expect(setManualMapMode(db, owner, up)).rejects.toMatchObject({ code: "CONFLICT" });
    const ev = events(id);
    await setManualMapMode(db, owner, id);
    await setManualMapMode(db, owner, id);
    expect(ev.filter((e) => e.type === "mapMode")).toEqual([{ type: "mapMode", mapMode: "manual" }]);
    expect((await getMeetingDetail(db, owner, id)).meeting.mapMode).toBe("manual");
  });
});
