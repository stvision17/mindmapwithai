import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { and, asc, eq, isNull } from "drizzle-orm";
import * as Y from "yjs";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { aiCallLog, aiUsage, mailOutbox, map, meeting, meetingAttendee, meetingReport, meetingSegment, project, projectMember, user } from "@/server/db/schema";
import { MAX_TEXT } from "@/server/mcp/mapOps";
import { createAuth } from "@/server/auth/auth";
import { AI_MONTHLY_LIMIT_KEY, setSetting } from "@/server/services/settings";
import { AI_KEYS } from "@/server/ai/service";
import { buildCliArgs } from "@/server/ai/cli";
import { creditSummary } from "@/server/ai/usage";
import { createFakeAiClient } from "@/server/ai/fake";
import type { AiClient, AiRequest } from "@/server/ai/client";
import { FLAG_KEY, SPAN_KEY, getTree, type TreeNode } from "@/lib/mindmap/doc";
import { createKeyedQueue } from "@/server/mcp/handler";
import { runOutboxOnce } from "@/server/mail/outbox";
import type { CollabHandle } from "@/server/runtime";
import { REPORT_LIMIT_MESSAGE, createMeeting, deleteMeeting, getMeetingDetail, setSpeakerNames } from "@/server/meetings/service";
import { renameSpeakerTokens, renameSpeakersInReport } from "@/server/meetings/speakers";
import { createAnthropicAiClient } from "@/server/ai/client";
import { subscribe, type MeetingEvent } from "@/server/meetings/events";
import { ensureMeetingMap, meetingMapRow } from "@/server/meetings/map";
import { MEETING_AI_USER_ID } from "@/server/meetings/system-user";
import { MaterialTermsSchema, extractMaterialTerms } from "@/server/meetings/materials";
import { CompleteOpsSchema } from "@/server/meetings/map-complete";
import {
  AI_SPENT_NOTE, FINAL_MAX_RETRIES, FINAL_TIMEOUT_MS, FinalNoMapSchema, FinalSchema, InterimReportSchema, InterimSchema, MAX_FINAL_REPORTS, MergeSchema, generateFinalReport, generateInterimReport,
  hasInterimTimer, saveFinal, type MeetingAiDeps,
} from "@/server/meetings/ai";
import { ADOPT_VERSION_LABEL, renameSpeakersInMap, writeMeetingMap } from "@/server/meetings/map-writer";
import { mapVersion } from "@/server/db/schema";
import { createMap } from "@/server/services/maps";
import { fromOutline } from "@/lib/mindmap/outline";
import { applyReview } from "@/server/meetings/review";
import { createMeetingAudioServer, type MeetingAudioHandle } from "@/server/meetings/audio-socket";
import { signMeetingToken } from "@/server/meetings/audio-auth";
import { createFakeSttClient } from "@/server/meetings/stt-client";
import { signCollabToken } from "@/server/collab/auth";
import { POST as reviewPOST } from "@/app/api/meetings/[id]/review/[itemId]/route";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser, grantFeatures } from "../helpers/fixtures";
import { FEATURE_OFF_MESSAGES } from "@/server/authz/features";
import { TEST_SECRET, startCollab, waitFor, type CollabTestEnv } from "../helpers/collab";
import { brand } from "@/brand";

let db: DB;
let env: CollabTestEnv;
let owner: SessionUser;
let editor: SessionUser;
let projectId: string;
let mapWrites: ReturnType<typeof createKeyedQueue>;
const unsubs: (() => void)[] = [];
const savedEnv = { fake: process.env.STT_FAKE, on: process.env.MEETINGS_ENABLED, dir: process.env.MEETING_DIR };

const session = (u: { id: string; username: string | null; name: string }): SessionUser => ({
  id: u.id, username: u.username ?? "", nickname: u.name, role: "user", mustChangePassword: false, theme: "white",
});

beforeEach(async () => {
  delete process.env.STT_FAKE;
  delete process.env.MEETINGS_ENABLED;
  db = await createTestDb();
  const auth = createAuth(db, { secret: TEST_SECRET, baseURL: "http://localhost:9194" });
  owner = session(await createUser(db, { username: `own_${Math.random().toString(36).slice(2, 7)}` }));
  editor = session(await createUser(db, { username: `ed_${Math.random().toString(36).slice(2, 7)}` }));
  projectId = (await createProjectFor(db, owner.id, "P")).id;
  await db.insert(projectMember).values({ projectId, userId: editor.id, role: "editor" });
  env = await startCollab({ db, auth });
  mapWrites = createKeyedQueue();
});

afterEach(async () => {
  for (const off of unsubs.splice(0)) off();
  await env.close();
  for (const [k, v] of [["STT_FAKE", savedEnv.fake], ["MEETINGS_ENABLED", savedEnv.on], ["MEETING_DIR", savedEnv.dir]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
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

/** An AiClient that answers `answer(req)` (schema-checked) once `release()` is called. */
function blocking(answer: (req: AiRequest<unknown>) => unknown) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let entered!: () => void;
  const started = new Promise<void>((r) => (entered = r));
  const calls: AiRequest<unknown>[] = [];
  const client: AiClient = {
    async generate<T>(req: AiRequest<T>): Promise<T> {
      calls.push(req as AiRequest<unknown>);
      entered();
      await gate;
      req.onUsage?.({ model: req.model, inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 });
      return req.schema.parse(answer(req as AiRequest<unknown>));
    },
  };
  return { client, calls, release, started };
}

/** Answers with `answer(req)`, schema-checked, and reports usage. */
function scripted(answer: (req: AiRequest<unknown>, n: number) => unknown) {
  const calls: AiRequest<unknown>[] = [];
  const client: AiClient = {
    async generate<T>(req: AiRequest<T>): Promise<T> {
      calls.push(req as AiRequest<unknown>);
      req.onUsage?.({ model: req.model, inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 });
      return req.schema.parse(answer(req as AiRequest<unknown>, calls.length));
    },
  };
  return { client, calls };
}

const deps = (api: AiClient | null, collab: CollabHandle | null = env.handle): MeetingAiDeps => ({
  db, api, cli: null, collab, mapWrites,
});

/** The final-pass requests (a first final pass also makes one meeting_complete call: the map completion). */
const finalCalls = (calls: AiRequest<unknown>[]) => calls.filter((c) => c.feature === "meeting_final");

const EMPTY_DELTA = { add: [], rewrite: [], remove: [], flags: [] };
const REPORT = { summary: ["요약"], decisions: [], todos: [] };

async function newMeeting(o: { title?: string; source?: "live" | "upload"; status?: "recording" | "done" } = {}) {
  const m = await createMeeting(db, owner, {
    projectId, title: o.title ?? "주간회의", source: o.source ?? "live", attendees: [{ name: "김철수" }, { name: "이영희" }],
  });
  await db.update(meeting).set({ status: o.status ?? "recording", startedAt: new Date() }).where(eq(meeting.id, m.id));
  return m.id;
}

async function withMap(id: string) {
  const mapId = await ensureMeetingMap(db, id);
  if (!mapId) throw new Error("no map");
  return mapId;
}

let liveSeq = 0;
async function addLive(id: string, parts: [number, number, string][]) {
  await db.insert(meetingSegment).values(
    parts.map(([startMs, endMs, text]) => ({ meetingId: id, kind: "live" as const, seq: liveSeq++, startMs, endMs, text })),
  );
}

async function setFinals(id: string, parts: [number, number, string, number | null][]) {
  await db.delete(meetingSegment).where(and(eq(meetingSegment.meetingId, id), eq(meetingSegment.kind, "final")));
  if (parts.length) {
    await db.insert(meetingSegment).values(
      parts.map(([startMs, endMs, text, speaker], seq) => ({ meetingId: id, kind: "final" as const, seq, startMs, endMs, text, speaker })),
    );
  }
}

const finals = async (id: string) =>
  db.select().from(meetingSegment).where(and(eq(meetingSegment.meetingId, id), eq(meetingSegment.kind, "final"))).orderBy(asc(meetingSegment.seq));
const reportOf = async (id: string) => (await db.select().from(meetingReport).where(eq(meetingReport.meetingId, id)))[0];
const meetingRow = async (id: string) => (await db.select().from(meeting).where(eq(meeting.id, id)))[0];

async function liveDoc(mapId: string): Promise<Y.Doc> {
  const live = env.handle.getLiveState(mapId);
  const state = live ?? (await db.select({ ydoc: map.ydoc }).from(map).where(eq(map.id, mapId)))[0].ydoc!;
  const d = new Y.Doc();
  Y.applyUpdate(d, state);
  return d;
}

const flat = (t: TreeNode): TreeNode[] => [t, ...t.children.flatMap(flat)];
const nodeNamed = async (mapId: string, text: string) => flat(getTree(await liveDoc(mapId))).find((n) => n.text === text);
const texts = async (mapId: string) => flat(getTree(await liveDoc(mapId))).map((n) => n.text);

function events(id: string) {
  const list: MeetingEvent[] = [];
  unsubs.push(subscribe(id, (e) => void list.push(e)));
  return list;
}

/** A collab handle whose editMap calls are counted (and can be observed). */
function spyCollab(inner: CollabHandle) {
  const log: string[] = [];
  const h: CollabHandle = {
    ...inner,
    editMap: async (mapId, actor, fn) => {
      log.push(`start ${mapId}`);
      await inner.editMap(mapId, actor, fn);
      log.push(`end ${mapId}`);
    },
  };
  return { handle: h, log };
}

/** Writes a node as an ai actor that is not the meeting AI (protected, like MCP Claude). */
async function addProtected(mapId: string, parentText: string, text: string) {
  await env.handle.editMap(mapId, { userId: owner.id, kind: "ai" }, (doc) => {
    const nodes = doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
    const parent = [...nodes.values()].find((n) => n.get("text") === parentText)!;
    const m = new Y.Map<unknown>();
    const id = crypto.randomUUID();
    for (const [k, v] of Object.entries({ id, parentId: parent.get("id"), text, order: "z", collapsed: false, color: null, emoji: null, note: "", links: [] })) m.set(k, v);
    nodes.set(id, m);
  });
}

// ─────────────────────────────────────────────────────────────────────────────── report

describe("meeting AI: reports", () => {
  it("interim report saved and published", async () => {
    const id = await newMeeting();
    await withMap(id);
    await addLive(id, [[0, 20_000, "예산을 논의합시다"], [20_000, 40_000, "다음 주까지 정리"]]);
    const ev = events(id);
    const ai = counted();
    const r = await generateInterimReport(deps(ai.client), id);
    expect(r?.report.summary.length).toBeGreaterThan(0);
    const rep = await reportOf(id);
    expect(rep.interim).toEqual(r!.report);
    expect(rep.interimThroughMs).toBe(40_000);
    expect(ev.some((e) => e.type === "interim" && JSON.stringify(e.report) === JSON.stringify(r!.report))).toBe(true);
    // billed to the meeting creator, logged as meeting_interim
    const logs = await db.select().from(aiCallLog);
    expect(logs.map((l) => [l.userId, l.feature])).toEqual([[owner.id, "meeting_interim"]]);
    // ...so it shows in the creator's own credit figure (내 사용량), not the editor's
    expect((await creditSummary(db, owner.id)).mineUsd).toBeCloseTo(logs[0].costUsdEstimate, 10);
    expect(logs[0].costUsdEstimate).toBeGreaterThan(0);
    expect((await creditSummary(db, editor.id)).mineUsd).toBe(0);
  });

  it("interim skipped when nothing new", async () => {
    const id = await newMeeting();
    const mapId = await withMap(id);
    await addLive(id, [[0, 40_000, "첫 안건"]]);
    const ai = counted();
    expect(await generateInterimReport(deps(ai.client), id)).not.toBeNull();
    expect(ai.calls).toHaveLength(1);
    const sv = Y.encodeStateVector(await liveDoc(mapId));
    expect(await generateInterimReport(deps(ai.client), id)).toBeNull();
    expect(ai.calls).toHaveLength(1);
    expect(Y.encodeStateVector(await liveDoc(mapId))).toEqual(sv);
  });

  it("interim skipped under 30 s of new span unless STT_FAKE", async () => {
    const id = await newMeeting();
    await withMap(id);
    await addLive(id, [[0, 5_000, "짧은 말"], [5_000, 10_000, "또 짧은 말"]]);
    const ai = counted();
    expect(await generateInterimReport(deps(ai.client), id)).toBeNull();
    expect(ai.calls).toHaveLength(0);
    process.env.STT_FAKE = "1";
    expect(await generateInterimReport(deps(ai.client), id)).not.toBeNull();
    expect(ai.calls).toHaveLength(1);
  });

  it("interim lines read `n. [mm:ss] text`; the outline marks ai and 사람 lines", async () => {
    const id = await newMeeting();
    const mapId = await withMap(id);
    await addProtected(mapId, "회의: 주간회의", "사람 가지");
    await addLive(id, [[65_000, 70_000, "첫 줄"], [70_000, 100_000, "둘째 줄"]]);
    const ai = counted();
    await generateInterimReport(deps(ai.client), id);
    const p = ai.calls[0].prompt;
    expect(p).toContain("1. [01:05] 첫 줄");
    expect(p).toContain("2. [01:10] 둘째 줄");
    expect(p).toMatch(/\[[^\]]+\] \(사람\) 회의: 주간회의/);
    expect(p).toMatch(/ {2}\[[^\]]+\] \(사람\) 사람 가지/);
    expect(p).toContain("<transcript>");
    expect(ai.calls[0].feature).toBe("meeting_interim");
    expect(ai.calls[0].model).toBe("claude-haiku-5-5");
    expect(ai.calls[0].effort).toBe("low");
  });

  it("final report writes review; fix with non-matching original is dropped", async () => {
    const id = await newMeeting({ status: "done" });
    await setFinals(id, [[0, 5_000, "예산은 삼백만 원입니다", 0], [5_000, 9_000, "다음 회의는 월요일", 1]]);
    const ai = scripted((req) => ({
      report: { summary: ["예산 확정"], decisions: ["예산 300만 원"], todos: [{ task: "회의록 공유", owner: "김철수" }] },
      review: [
        { kind: "fix", line: 1, original: "삼백만 원", suggestion: "300만 원", reason: "숫자 표기" },
        { kind: "fix", line: 2, original: "화요일", suggestion: "수요일", reason: "없는 말" },
        { kind: "flag", line: 2, original: "월요일", reason: "날짜 확인" },
      ],
      delta: EMPTY_DELTA,
      _feature: req.feature,
    }));
    await generateFinalReport(deps(ai.client), id);
    const rep = await reportOf(id);
    expect(rep.final).toEqual({ summary: ["예산 확정"], decisions: ["예산 300만 원"], todos: [{ task: "회의록 공유", owner: "김철수" }] });
    const segs = await finals(id);
    expect(rep.review.map((r) => [r.kind, r.segmentId, r.original, r.state])).toEqual([
      ["fix", segs[0].id, "삼백만 원", "open"],
      ["flag", segs[1].id, "월요일", "open"],
    ]);
    expect(ai.calls[0].feature).toBe("meeting_final");
    expect(ai.calls[0].model).toBe("claude-sonnet-5-5");
    expect(ai.calls[0].effort).toBe("medium");
  });

  it("accept fix updates segment text; revert restores", async () => {
    const id = await newMeeting({ status: "done" });
    await setFinals(id, [[0, 5_000, "예산을 논의했다", 0]]);
    await generateFinalReport(deps(createFakeAiClient()), id);
    const [item] = (await reportOf(id)).review;
    expect(item.kind).toBe("fix");
    const before = (await finals(id))[0].text;
    await applyReview(db, owner, id, item.id, "accept");
    const after = (await finals(id))[0].text;
    expect(after).not.toBe(before);
    expect(after).toContain(item.suggestion!);
    expect((await reportOf(id)).review[0].state).toBe("accepted");
    await applyReview(db, owner, id, item.id, "revert");
    expect((await finals(id))[0].text).toBe(before);
    expect((await reportOf(id)).review[0].state).toBe("reverted");
    // GET /api/meetings/[id] carries the report (the map is meeting.mapId)
    const detail = await getMeetingDetail(db, owner, id);
    expect(detail.report?.final).toEqual((await reportOf(id)).final);
    expect(detail.report?.review.map((r) => r.state)).toEqual(["reverted"]);
    // a viewer may not, an unknown item is not found
    const viewer = session(await createUser(db, { username: `vw_${Math.random().toString(36).slice(2, 7)}` }));
    await db.insert(projectMember).values({ projectId, userId: viewer.id, role: "viewer" });
    await expect(applyReview(db, viewer, id, item.id, "accept")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(applyReview(db, owner, id, "nope", "accept")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("a suggestion with $ patterns is applied as plain text", async () => {
    const id = await newMeeting({ status: "done" });
    await setFinals(id, [[0, 5_000, "가격은 오천 원", 0]]);
    const ai = scripted(() => ({
      report: REPORT,
      review: [{ kind: "fix", line: 1, original: "오천 원", suggestion: "$$5,000 $& $'", reason: "숫자" }],
      delta: EMPTY_DELTA,
    }));
    await generateFinalReport(deps(ai.client), id);
    const [item] = (await reportOf(id)).review;
    await applyReview(db, owner, id, item.id, "accept");
    expect((await finals(id))[0].text).toBe("가격은 $$5,000 $& $'");
    // carried to a re-run's new segment the same way
    await setFinals(id, [[0, 5_000, "가격은 오천 원", 0]]);
    await generateFinalReport(deps(ai.client), id);
    expect((await finals(id))[0].text).toBe("가격은 $$5,000 $& $'");
    await applyReview(db, owner, id, item.id, "revert");
    expect((await finals(id))[0].text).toBe("가격은 오천 원");
  });

  it("the meeting schemas pass the API's structured-output helpers (Haiku and Sonnet paths)", async () => {
    const seen: Record<string, unknown>[] = [];
    const reply = async (params: Record<string, unknown>) => {
      seen.push(params);
      return { model: params.model, stop_reason: "end_turn", parsed_output: { report: REPORT, review: [], delta: EMPTY_DELTA, schedules: [], terms: [] }, usage: {} };
    };
    const client = createAnthropicAiClient("k", { sdk: { messages: { parse: reply, create: reply }, beta: { messages: { parse: reply } } } });
    const cases = [
      ["claude-haiku-5-5", InterimSchema],
      ["claude-sonnet-5-5", FinalSchema],
      ["claude-sonnet-5-5", MergeSchema],
      ["claude-haiku-5-5", InterimReportSchema],
      ["claude-sonnet-5-5", FinalNoMapSchema],
      ["claude-haiku-5-5", MaterialTermsSchema],
      ["claude-sonnet-5-5", CompleteOpsSchema],
    ] as const;
    for (const [model, schema] of cases) {
      await client.generate({ feature: "meeting_final", model, system: "s", prompt: "p", schema: schema as never, effort: "medium" });
    }
    for (const p of seen) {
      const json = JSON.stringify((p.output_config as { format: unknown }).format);
      expect(json).toContain('"type":"json_schema"');
      expect(json).not.toMatch(/prefixItems|maxLength|minLength|"minimum"|"maximum"|maxItems|"minItems":[2-9]|oneOf/);
    }
    expect(seen).toHaveLength(7);
    // the final pass's 🟣 terms are part of both final schemas
    for (const k of [1, 4]) expect(JSON.stringify((seen[k].output_config as { format: unknown }).format)).toContain('"terms"');
  });

  it("a final that fails every time stops after MAX attempts (fix I-1)", async () => {
    const id = await newMeeting({ status: "done", source: "upload" });
    await setFinals(id, [[0, 5_000, "예산", 0]]);
    let calls = 0;
    const failing: AiClient = {
      async generate() {
        calls++;
        throw new Error("model down");
      },
    };
    for (let i = 0; i < MAX_FINAL_REPORTS; i++) {
      await expect(generateFinalReport(deps(failing), id)).rejects.toMatchObject({ code: "AI_FAILED" });
    }
    expect(calls).toBe(MAX_FINAL_REPORTS);
    expect((await reportOf(id)).finalRuns).toBe(MAX_FINAL_REPORTS);
    // boot requeue / late chunks run it again: no more model calls, a note for the done meeting
    for (let i = 0; i < 2; i++) expect(await generateFinalReport(deps(failing), id)).toEqual({ note: REPORT_LIMIT_MESSAGE });
    expect(calls).toBe(MAX_FINAL_REPORTS);
  });

  it("an attempt that never reached a model (AI_LIMIT, AI_EXHAUSTED) is given back", async () => {
    const id = await newMeeting({ status: "done", source: "upload" });
    await setFinals(id, [[0, 5_000, "예산", 0]]);
    const ai = counted();
    await setSetting(db, AI_MONTHLY_LIMIT_KEY, 0);
    for (let i = 0; i < MAX_FINAL_REPORTS + 2; i++) {
      await expect(generateFinalReport(deps(ai.client), id)).rejects.toMatchObject({ code: "AI_LIMIT" });
    }
    expect((await reportOf(id)).finalRuns).toBe(0);
    await setSetting(db, AI_MONTHLY_LIMIT_KEY, null);
    await setSetting(db, AI_KEYS.exhausted, { since: new Date().toISOString() });
    await expect(generateFinalReport(deps(ai.client), id)).rejects.toMatchObject({ code: "AI_EXHAUSTED" });
    expect((await reportOf(id)).finalRuns).toBe(0);
    expect(ai.calls).toHaveLength(0);
    // once the quota / credit is back the report is made and counted
    await setSetting(db, AI_KEYS.exhausted, null);
    await generateFinalReport(deps(ai.client), id);
    expect(finalCalls(ai.calls)).toHaveLength(1);
    expect((await reportOf(id)).finalRuns).toBe(1);
    expect((await reportOf(id)).final).not.toBeNull();
  });

  it("the creator's meeting bundle off: the final fails FEATURE_OFF before any model call and the attempt is given back", async () => {
    const id = await newMeeting({ status: "done", source: "upload" });
    await setFinals(id, [[0, 5_000, "예산", 0]]);
    const ai = counted();
    await grantFeatures(db, owner.id, { meeting: false });
    for (let i = 0; i < MAX_FINAL_REPORTS + 1; i++) {
      await expect(generateFinalReport(deps(ai.client), id)).rejects.toMatchObject({ code: "FEATURE_OFF", message: FEATURE_OFF_MESSAGES.meeting });
    }
    expect(ai.calls).toHaveLength(0);
    expect((await reportOf(id)).finalRuns).toBe(0);
    const [usage] = await db.select().from(aiUsage).where(eq(aiUsage.userId, owner.id));
    expect(usage?.count ?? 0).toBe(0);
    // switched back on: the report is made
    await grantFeatures(db, owner.id, { meeting: true });
    await generateFinalReport(deps(ai.client), id);
    expect(finalCalls(ai.calls)).toHaveLength(1);
  });

  it("an attendee's own meeting bundle is never read: the creator's decides", async () => {
    const id = await newMeeting({ status: "done", source: "upload" });
    await setFinals(id, [[0, 5_000, "예산", 0]]);
    await grantFeatures(db, editor.id, { ai: false, search: false, meeting: false });
    const ai = counted();
    await generateFinalReport(deps(ai.client), id);
    expect(finalCalls(ai.calls)).toHaveLength(1);
  });

  it("the creator's meeting bundle off: material terms are skipped (no call), the upload is not failed", async () => {
    await grantFeatures(db, owner.id, { meeting: false });
    const ai = counted();
    expect(await extractMaterialTerms({ db, api: ai.client, cli: null }, owner.id, "회의 자료 본문")).toEqual([]);
    expect(ai.calls).toHaveLength(0);
  });

  it("the creator's meeting bundle off: the interim is skipped with the notice and recording goes on", async () => {
    const id = await newMeeting();
    await withMap(id);
    await addLive(id, [[0, 40_000, "안건"]]);
    await grantFeatures(db, owner.id, { meeting: false });
    const ev = events(id);
    const ai = counted();
    expect(await generateInterimReport(deps(ai.client), id)).toBeNull();
    expect(ai.calls).toHaveLength(0);
    expect((await meetingRow(id)).status).toBe("recording");
    expect(ev.some((e) => e.type === "status" && e.note === FEATURE_OFF_MESSAGES.meeting)).toBe(true);
  });

  it("a multi-part attempt whose later part hits AI_LIMIT is not given back (an earlier part was billed)", async () => {
    const id = await newMeeting({ status: "done" });
    await withMap(id);
    const segs: [number, number, string, number | null][] = [];
    for (let i = 0; i < 100; i++) segs.push([i * 30_000, i * 30_000 + 29_000, `${i}번째 발언 `.padEnd(600, "가"), 0]);
    await setFinals(id, segs);
    const ai = scripted(() => ({ report: { summary: ["부분"], decisions: [], todos: [] }, review: [], delta: EMPTY_DELTA }));
    await setSetting(db, AI_MONTHLY_LIMIT_KEY, 1); // part 1 is the one allowed request
    await expect(generateFinalReport(deps(ai.client), id)).rejects.toMatchObject({ code: "AI_LIMIT" });
    expect(ai.calls).toHaveLength(1);
    expect((await reportOf(id)).finalRuns).toBe(1);
  });

  it("an AI_FAILED attempt (the model was reached) stays counted", async () => {
    const id = await newMeeting({ status: "done", source: "upload" });
    await setFinals(id, [[0, 5_000, "예산", 0]]);
    const failing: AiClient = {
      async generate() {
        throw new Error("model down");
      },
    };
    await expect(generateFinalReport(deps(failing), id)).rejects.toMatchObject({ code: "AI_FAILED" });
    expect((await reportOf(id)).finalRuns).toBe(1);
  });

  it("the final calls use their own timeout and retries; the interim keeps the defaults (fix I-2)", async () => {
    const seen: { params: Record<string, unknown>; options?: Record<string, unknown> }[] = [];
    const reply = async (params: Record<string, unknown>, options?: Record<string, unknown>) => {
      seen.push({ params, options });
      const parsed = String((params.messages as { content: string }[])[0].content).includes("<part_reports>")
        ? { report: REPORT }
        : { report: REPORT, review: [], delta: EMPTY_DELTA };
      return { model: params.model, stop_reason: "end_turn", parsed_output: parsed, usage: {} };
    };
    const api = createAnthropicAiClient("k", { sdk: { messages: { parse: reply, create: reply }, beta: { messages: { parse: reply } } } });
    const id = await newMeeting({ status: "done" });
    const segs: [number, number, string, number | null][] = [];
    for (let i = 0; i < 100; i++) segs.push([i * 30_000, i * 30_000 + 29_000, "가".repeat(600), 0]);
    await setFinals(id, segs);
    await generateFinalReport(deps(api), id);
    expect(seen).toHaveLength(4); // three parts + the merge
    for (const s of seen) expect(s.options).toEqual({ timeout: FINAL_TIMEOUT_MS, maxRetries: FINAL_MAX_RETRIES });
    const live = await newMeeting();
    await withMap(live);
    await addLive(live, [[0, 40_000, "안건"]]);
    seen.length = 0;
    await generateInterimReport(deps(api), live);
    expect(seen).toHaveLength(1);
    expect(seen[0].options).toBeUndefined();
  });

  it("the first final pass gets the re-run hint when the map already has meeting-ai branches", async () => {
    const id = await newMeeting();
    await withMap(id);
    await addLive(id, [[0, 40_000, "안건"]]);
    await generateInterimReport(deps(createFakeAiClient()), id);
    await db.update(meeting).set({ status: "done" }).where(eq(meeting.id, id));
    await setFinals(id, [[0, 5_000, "예산", 0]]);
    const ai = counted();
    await generateFinalReport(deps(ai.client), id);
    expect(ai.calls[0].prompt).toContain("(ai) branches from an earlier pass");
    // a map with no meeting-ai branch gets no hint
    const fresh = await newMeeting({ status: "done", source: "upload" });
    await setFinals(fresh, [[0, 5_000, "예산", 0]]);
    const b = counted();
    await generateFinalReport(deps(b.client), fresh);
    expect(b.calls[0].prompt).not.toContain("earlier pass");
  });

  it("a failed re-run still moves the review to the new segment ids", async () => {
    const id = await newMeeting({ status: "done" });
    await setFinals(id, [[0, 5_000, "예산을 논의했다", 0]]);
    await generateFinalReport(deps(createFakeAiClient()), id);
    const [item] = (await reportOf(id)).review;
    await applyReview(db, owner, id, item.id, "accept");
    await setFinals(id, [[0, 5_000, "예산을 논의했다", 0], [5_000, 9_000, "새로 들린 말", 1]]);
    const failing: AiClient = { generate: async () => Promise.reject(new Error("down")) };
    await expect(generateFinalReport(deps(failing), id)).rejects.toBeTruthy();
    const segs = await finals(id);
    const rep = await reportOf(id);
    expect(rep.review[0].segmentId).toBe(segs[0].id);
    expect(segs[0].text).toContain(item.suggestion!);
  });

  it("a meeting map purged before the first final succeeded is not recreated", async () => {
    const id = await newMeeting({ status: "done" });
    const mapId = await withMap(id);
    await db.delete(map).where(eq(map.id, mapId)); // purged: meeting.mapId goes null
    expect((await meetingRow(id)).mapId).toBeNull();
    await setFinals(id, [[0, 5_000, "예산", 0]]);
    await generateFinalReport(deps(createFakeAiClient()), id);
    expect((await meetingRow(id)).mapId).toBeNull();
    expect(await db.select().from(map).where(eq(map.projectId, projectId))).toEqual([]);
    expect((await reportOf(id)).final).not.toBeNull();
    expect(await ensureMeetingMap(db, id, { fallbackUserId: owner.id })).toBeNull();
  });

  it("exhausted credit skips interim without stopping", async () => {
    const id = await newMeeting();
    const mapId = await withMap(id);
    await addLive(id, [[0, 40_000, "안건"]]);
    await setSetting(db, AI_KEYS.exhausted, { since: new Date().toISOString() });
    const ev = events(id);
    const ai = counted();
    const sv = Y.encodeStateVector(await liveDoc(mapId));
    expect(await generateInterimReport(deps(ai.client), id)).toBeNull();
    expect(ai.calls).toHaveLength(0);
    expect(Y.encodeStateVector(await liveDoc(mapId))).toEqual(sv);
    expect((await meetingRow(id)).status).toBe("recording");
    expect(ev.some((e) => e.type === "status" && e.note === AI_SPENT_NOTE)).toBe(true);
    // the lines are not consumed: once credit is back, the next tick covers them
    await setSetting(db, AI_KEYS.exhausted, null);
    expect(await generateInterimReport(deps(ai.client), id)).not.toBeNull();
  });

  it("long transcript is summarized in parts", async () => {
    const id = await newMeeting({ status: "done" });
    const mapId = await withMap(id);
    // 50 minutes, about 60k characters: three 20-minute parts
    const segs: [number, number, string, number | null][] = [];
    for (let i = 0; i < 100; i++) segs.push([i * 30_000, i * 30_000 + 29_000, `${i}번째 발언 `.padEnd(600, "가"), 0]);
    await setFinals(id, segs);
    const ai = scripted((req, n) => {
      if (req.prompt.includes("<part_reports>")) return { report: { summary: ["합친 요약"], decisions: [], todos: [] } };
      const root = /\[([^\]]+)\] \(사람\) 회의: 주간회의/.exec(req.prompt)![1];
      return {
        report: { summary: [`부분 ${n}`], decisions: [], todos: [] },
        review: [],
        delta: { ...EMPTY_DELTA, add: [{ ref: "a", parent: root, text: `부분 ${n}`, lines: { from: 1, to: 2 } }] },
      };
    });
    await generateFinalReport(deps(ai.client), id);
    expect(finalCalls(ai.calls)).toHaveLength(4);
    // each part sees the map after the previous part's delta
    expect(ai.calls[1].prompt).toContain("(ai) 부분 1");
    expect(ai.calls[2].prompt).toContain("(ai) 부분 2");
    expect(ai.calls[3].prompt).toContain("<part_reports>");
    expect((await texts(mapId)).filter((t) => t.startsWith("부분"))).toEqual(["부분 1", "부분 2", "부분 3"]);
    expect((await reportOf(id)).final).toEqual({ summary: ["합친 요약"], decisions: [], todos: [] });
    // part 2's lines are numbered from 1 again: its branch covers the part's first two lines
    const second = (await nodeNamed(mapId, "부분 2"))!;
    expect(second.meetingSpan).toEqual({ startMs: 40 * 30_000, endMs: 41 * 30_000 + 29_000 });
  });

  it("a re-run with the same final text makes no AI call and keeps accepted fixes", async () => {
    const id = await newMeeting({ status: "done" });
    await setFinals(id, [[0, 5_000, "예산을 논의했다", 0]]);
    const ai = counted();
    await generateFinalReport(deps(ai.client), id);
    const [item] = (await reportOf(id)).review;
    await applyReview(db, owner, id, item.id, "accept");
    // a re-run re-transcribes: same raw text, new segment ids
    await setFinals(id, [[0, 5_000, "예산을 논의했다", 0]]);
    await generateFinalReport(deps(ai.client), id);
    expect(finalCalls(ai.calls)).toHaveLength(1);
    const segs = await finals(id);
    const rep = await reportOf(id);
    expect(rep.review[0].segmentId).toBe(segs[0].id);
    expect(rep.review[0].state).toBe("accepted");
    expect(segs[0].text).toContain(item.suggestion!);
    expect(rep.finalRuns).toBe(1);
  });

  it(`final reports stop after ${MAX_FINAL_REPORTS} runs per meeting (cost bound)`, async () => {
    const id = await newMeeting({ status: "done" });
    const ai = counted();
    for (let i = 0; i < MAX_FINAL_REPORTS + 2; i++) {
      await setFinals(id, [[0, 5_000, `다른 내용 ${i}`, 0]]);
      await generateFinalReport(deps(ai.client), id);
    }
    expect(finalCalls(ai.calls)).toHaveLength(MAX_FINAL_REPORTS);
    expect((await reportOf(id)).finalRuns).toBe(MAX_FINAL_REPORTS);
  });

  it("the meeting schemas stay structured-output and CLI compatible (no tuples or constraints)", () => {
    for (const schema of [InterimSchema, InterimReportSchema, FinalSchema, FinalNoMapSchema, MergeSchema, MaterialTermsSchema, CompleteOpsSchema]) {
      const args = buildCliArgs({ feature: "meeting_final", model: "claude-sonnet-5-5", system: "s", prompt: "p", schema, effort: "low" } as AiRequest<unknown>);
      const json = args[args.indexOf("--json-schema") + 1];
      expect(json).not.toMatch(/prefixItems|maxLength|minLength|minimum|maximum|maxItems|"minItems":[2-9]|oneOf/);
      if (schema === FinalSchema || schema === FinalNoMapSchema) expect(json).toContain('"terms"');
    }
    // R-b: an answer without terms (older fakes, a model omitting them) still parses, as no terms
    expect(FinalSchema.parse({ report: REPORT, review: [], delta: EMPTY_DELTA }).terms).toEqual([]);
    expect(FinalNoMapSchema.parse({ report: REPORT, review: [] }).terms).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────── map

describe("meeting AI: the meeting map", () => {
  it("interim call returns report and delta in one AI call", async () => {
    const id = await newMeeting();
    const mapId = await withMap(id);
    await addLive(id, [[3_000, 9_000, "첫 줄"], [9_000, 40_000, "둘째 줄"]]);
    const ai = counted();
    const r = await generateInterimReport(deps(ai.client), id);
    expect(ai.calls).toHaveLength(1);
    expect(r?.map?.added).toBe(1);
    const n = (await nodeNamed(mapId, "테스트 주제 1"))!;
    const raw = (await liveDoc(mapId)).getMap("nodes").get(n.id) as Y.Map<unknown>;
    expect(raw.get("editedKind")).toBe("ai");
    expect(raw.get("editedBy")).toBe(MEETING_AI_USER_ID);
    expect(raw.get(SPAN_KEY)).toEqual({ startMs: 3_000, endMs: 9_000 });
    expect(raw.get(FLAG_KEY)).toEqual({ reason: "테스트 확인" });
    // the next interim adds the next topic
    await addLive(id, [[40_000, 80_000, "셋째 줄"]]);
    await generateInterimReport(deps(ai.client), id);
    expect(await nodeNamed(mapId, "테스트 주제 2")).toBeTruthy();
  });

  it("a human edit made while the AI call runs survives", async () => {
    const id = await newMeeting();
    const mapId = await withMap(id);
    await addLive(id, [[0, 40_000, "첫 안건"]]);
    await generateInterimReport(deps(createFakeAiClient()), id);
    const target = (await nodeNamed(mapId, "테스트 주제 1"))!;
    await addLive(id, [[40_000, 80_000, "둘째 안건"]]);
    const ai = blocking(() => ({
      report: REPORT,
      delta: { ...EMPTY_DELTA, rewrite: [{ id: target.id, seen: "테스트 주제 1", text: "AI가 고침" }] },
    }));
    const run = generateInterimReport(deps(ai.client), id);
    await ai.started;
    const c = env.connect(signCollabToken(TEST_SECRET, owner.id), mapId);
    await waitFor(() => (c.doc.getMap("nodes") as Y.Map<Y.Map<unknown>>).get(target.id), 8000, "client synced");
    (c.doc.getMap("nodes") as Y.Map<Y.Map<unknown>>).get(target.id)!.set("text", "사람이 고침");
    await waitFor(async () => (await nodeNamed(mapId, "사람이 고침")) !== undefined, 8000, "human edit on the server");
    ai.release();
    const r = await run;
    expect(r?.map?.rewritten).toBe(0);
    expect(r?.map?.dropped.some((d) => d.id === target.id && (d.reason === "protected" || d.reason === "stale"))).toBe(true);
    const raw = (await liveDoc(mapId)).getMap("nodes").get(target.id) as Y.Map<unknown>;
    expect(raw.get("text")).toBe("사람이 고침");
    expect(raw.get("editedKind")).toBe("human");
  });

  it("final pass follows the same protection; names come from speakerMap", async () => {
    const id = await newMeeting({ status: "done" });
    const mapId = await withMap(id);
    await addLive(id, [[0, 40_000, "안건"]]);
    await db.update(meeting).set({ status: "recording" }).where(eq(meeting.id, id));
    await generateInterimReport(deps(createFakeAiClient()), id);
    await db.update(meeting).set({ status: "done" }).where(eq(meeting.id, id));
    await addProtected(mapId, "회의: 주간회의", "보호된 가지");
    const kim = (await db.query.meetingAttendee.findMany({ where: (a, { eq: e }) => e(a.meetingId, id) })).find((a) => a.name === "김철수")!;
    await db.update(meeting).set({ speakerMap: { "0": kim.id } }).where(eq(meeting.id, id));
    await setFinals(id, [[0, 5_000, "예산을 봅시다", 0], [65_000, 70_000, "좋습니다", 1]]);
    const prot = (await nodeNamed(mapId, "보호된 가지"))!;
    const ai = counted(
      scripted((req) => {
        const fake = /\[([^\]]+)\] \(ai\) 테스트 주제 1/.exec(req.prompt)![1];
        return {
          report: REPORT,
          review: [],
          delta: {
            ...EMPTY_DELTA,
            rewrite: [
              { id: prot.id, seen: "보호된 가지", text: "덮어씀" },
              { id: fake, seen: "테스트 주제 1", text: "테스트 주제 1 (정리)" },
            ],
          },
        };
      }).client,
    );
    await generateFinalReport(deps(ai.client), id);
    expect(ai.calls[0].prompt).toContain("1. [00:00 김철수] 예산을 봅시다");
    expect(ai.calls[0].prompt).toContain("2. [01:05 화자2] 좋습니다");
    expect(await nodeNamed(mapId, "보호된 가지")).toBeTruthy();
    expect(await nodeNamed(mapId, "덮어씀")).toBeUndefined();
    expect(await nodeNamed(mapId, "테스트 주제 1 (정리)")).toBeTruthy();
  });

  it("a re-run replaces the report but never applies a final delta (R2)", async () => {
    const id = await newMeeting({ status: "done" });
    const mapId = await withMap(id);
    await addLive(id, [[0, 40_000, "안건"]]);
    await db.update(meeting).set({ status: "recording" }).where(eq(meeting.id, id));
    await generateInterimReport(deps(createFakeAiClient()), id);
    await db.update(meeting).set({ status: "done" }).where(eq(meeting.id, id));
    await setFinals(id, [[0, 5_000, "첫 받아쓰기", 0]]);
    await generateFinalReport(deps(createFakeAiClient()), id);
    expect(await nodeNamed(mapId, "테스트 주제 1 (정리)")).toBeTruthy();
    const firstReview = (await reportOf(id)).review;
    // 「받아쓰기 요청」: a new transcript; the re-run is report-only (no <map>, no delta: R2)
    await setFinals(id, [[0, 5_000, "다시 받아쓴 글", 0]]);
    const ai = scripted(() => ({
      report: { summary: ["다시 만든 요약"], decisions: [], todos: [] },
      review: [{ kind: "flag", line: 1, original: "다시", reason: "확인" }],
      delta: { ...EMPTY_DELTA, add: [{ ref: "n", parent: "x", text: "다시 정리", lines: { from: 1, to: 1 } }] },
    }));
    await generateFinalReport(deps(ai.client), id);
    expect(ai.calls.map((c) => c.feature)).toEqual(["meeting_final"]);
    expect(ai.calls[0].prompt).not.toContain("<map>");
    expect(await nodeNamed(mapId, "테스트 주제 1 (정리)")).toBeTruthy();
    expect(await nodeNamed(mapId, "다시 정리")).toBeFalsy();
    const rep = await reportOf(id);
    // replaced, never appended
    expect(rep.final).toEqual({ summary: ["다시 만든 요약"], decisions: [], todos: [] });
    expect(rep.review).toHaveLength(1);
    expect(rep.review[0].id).not.toBe(firstReview[0].id);
    expect(rep.finalRuns).toBe(2);
  });

  it("in-flight interim delta is dropped after the meeting finishes", async () => {
    const id = await newMeeting();
    const mapId = await withMap(id);
    await addLive(id, [[0, 40_000, "안건"]]);
    const root = (await liveDoc(mapId)).getMap("meta").get("rootId") as string;
    const ai = blocking(() => ({
      report: REPORT,
      delta: { ...EMPTY_DELTA, add: [{ ref: "a", parent: root, text: "늦은 가지", lines: { from: 1, to: 1 } }] },
    }));
    const sv = Y.encodeStateVector(await liveDoc(mapId));
    const run = generateInterimReport(deps(ai.client), id);
    await ai.started;
    await db.update(meeting).set({ endedAt: new Date(), status: "queued" }).where(eq(meeting.id, id));
    ai.release();
    const r = await run;
    expect(r?.map).toBeNull();
    expect((await reportOf(id)).interim).toEqual(REPORT);
    expect(Y.encodeStateVector(await liveDoc(mapId))).toEqual(sv);
  });

  it("interim timer survives a socket reconnect and stops at finish", async () => {
    process.env.MEETINGS_ENABLED = "1";
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "meet-ai-"));
    process.env.MEETING_DIR = dir;
    const ticks: string[] = [];
    let handle: MeetingAudioHandle | null = null;
    let server: Server | null = null;
    const sockets: WebSocket[] = [];
    try {
      handle = createMeetingAudioServer({
        db,
        stt: createFakeSttClient(),
        secret: TEST_SECRET,
        tickMs: 20,
        collab: env.handle,
        mapWrites,
        interimMs: 40,
        interimTick: async (mid) => void ticks.push(mid),
      });
      server = createServer((_q, s) => s.end());
      server.on("upgrade", (req, socket, head) => handle!.handleUpgrade(req, socket, head));
      await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
      const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/meeting-audio`;
      const m = await createMeeting(db, owner, { projectId, title: "주간회의", source: "live", attendees: [] });
      const ev = events(m.id);
      const open = async () => {
        const ws = new WebSocket(`${url}?token=${signMeetingToken(TEST_SECRET, { meetingId: m.id, userId: owner.id }, Date.now())}`);
        ws.on("error", () => {});
        sockets.push(ws);
        await new Promise<void>((r) => ws.once("open", () => r()));
        return ws;
      };
      const a = await open();
      await waitFor(() => hasInterimTimer(m.id), 4000, "timer");
      // the map is created on the ready → recording transition and announced
      await waitFor(async () => !!(await meetingRow(m.id)).mapId, 4000, "map");
      const mapId = (await meetingRow(m.id)).mapId!;
      await waitFor(() => ev.some((e) => e.type === "status" && e.mapId === mapId), 4000, "mapId event");
      await waitFor(() => ticks.length >= 2, 4000, "ticks");
      a.close();
      await open(); // reconnect: same timer
      const b = sockets.at(-1)!;
      await waitFor(() => ticks.length >= 4, 4000, "ticks after reconnect");
      const ids = new Set(ticks);
      expect([...ids]).toEqual([m.id]);
      b.send("finish");
      await waitFor(() => !hasInterimTimer(m.id), 4000, "timer stopped");
      const n = ticks.length;
      await new Promise((r) => setTimeout(r, 200));
      expect(ticks.length).toBe(n);
    } finally {
      for (const ws of sockets) ws.terminate();
      await handle?.destroy();
      if (server) await new Promise<void>((r) => server!.close(() => r()));
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("map write skipped when the map was deleted", async () => {
    const id = await newMeeting();
    const mapId = await withMap(id);
    await db.update(map).set({ deletedAt: new Date() }).where(eq(map.id, mapId));
    await addLive(id, [[0, 40_000, "안건"]]);
    const spy = spyCollab(env.handle);
    const r = await generateInterimReport(deps(createFakeAiClient(), spy.handle), id);
    expect(r?.map).toBeNull();
    expect(spy.log).toEqual([]);
    expect((await reportOf(id)).interim).toEqual(r!.report);
  });

  it("meeting and MCP writes to one map are serialised", async () => {
    const id = await newMeeting();
    const mapId = await withMap(id);
    const root = (await liveDoc(mapId)).getMap("meta").get("rootId") as string;
    const spy = spyCollab(env.handle);
    let release!: () => void;
    const mcpJob = mapWrites.run(mapId, async () => {
      spy.log.push("mcp start");
      await new Promise<void>((r) => (release = r));
      spy.log.push("mcp end");
    });
    const delta = { ...EMPTY_DELTA, add: [{ ref: "a", parent: root, text: "새 가지", lines: [1, 1] as [number, number] }] };
    const write = writeMeetingMap(deps(null, spy.handle), id, delta, { lineSpans: [{ startMs: 0, endMs: 1 }], mode: "live" });
    await new Promise((r) => setTimeout(r, 100));
    expect(spy.log).toEqual(["mcp start"]);
    release();
    await mcpJob;
    expect((await write)?.added).toBe(1);
    expect(spy.log).toEqual(["mcp start", "mcp end", `start ${mapId}`, `end ${mapId}`]);
  });

  it("ensureMeetingMap: project, title, root layout", async () => {
    const id = await newMeeting();
    const ev = events(id);
    const mapId = (await ensureMeetingMap(db, id))!;
    const [row] = await db.select().from(map).where(eq(map.id, mapId));
    expect(row.projectId).toBe(projectId);
    expect(row.title).toBe("회의: 주간회의");
    expect(row.createdBy).toBe(owner.id);
    const tree = getTree(await liveDoc(mapId));
    expect(tree.text).toBe("회의: 주간회의");
    expect(tree.layout).toBe("right");
    expect((await meetingRow(id)).mapId).toBe(mapId);
    expect(ev.some((e) => e.type === "status" && e.mapId === mapId)).toBe(true);
    // a second call returns the same map
    expect(await ensureMeetingMap(db, id)).toBe(mapId);
    expect(await meetingMapRow(db, id)).toEqual({ id: mapId, deletedAt: null, otherProject: false, meetingDeleted: false });

    // a 200-character title is cut to 200
    const long = await newMeeting();
    await db.update(meeting).set({ title: "가".repeat(200) }).where(eq(meeting.id, long));
    const longMap = (await ensureMeetingMap(db, long))!;
    const [lr] = await db.select().from(map).where(eq(map.id, longMap));
    expect(lr.title).toBe(`회의: ${"가".repeat(196)}`);
    expect(lr.title.length).toBe(200);

    // a creator without create rights falls back to the recording user
    const other = await newMeeting();
    await db.update(meeting).set({ createdBy: editor.id }).where(eq(meeting.id, other));
    await db.update(projectMember).set({ role: "viewer" }).where(and(eq(projectMember.projectId, projectId), eq(projectMember.userId, editor.id)));
    const fb = (await ensureMeetingMap(db, other, { fallbackUserId: owner.id }))!;
    expect((await db.select().from(map).where(eq(map.id, fb)))[0].createdBy).toBe(owner.id);

    // no usable user: null, the meeting is unchanged
    const none = await newMeeting();
    await db.update(meeting).set({ createdBy: null }).where(eq(meeting.id, none));
    const beforeRow = await meetingRow(none);
    expect(await ensureMeetingMap(db, none)).toBeNull();
    const afterRow = await meetingRow(none);
    expect([afterRow.status, afterRow.mapId]).toEqual([beforeRow.status, null]);

    // two concurrent calls: one live map
    const race = await newMeeting({ title: "경쟁" });
    const [x, y] = await Promise.all([ensureMeetingMap(db, race), ensureMeetingMap(db, race)]);
    expect(x).toBe(y);
    const live = await db.select().from(map).where(and(eq(map.title, "회의: 경쟁"), isNull(map.deletedAt)));
    expect(live.map((r) => r.id)).toEqual([x]);
    // the loser's map is purged, not left in the creator's trash
    const all = await db.select().from(map).where(eq(map.title, "회의: 경쟁"));
    expect(all.map((r) => r.id)).toEqual([x]);
  });

  it("ensureMeetingMap throwing does not stop the final report", async () => {
    const id = await newMeeting({ status: "done", source: "upload" });
    // the project is gone: createMap throws NOT_FOUND inside ensureMeetingMap
    await db.update(project).set({ deletedAt: new Date() }).where(eq(project.id, projectId));
    await setFinals(id, [[0, 5_000, "예산", 0]]);
    await generateFinalReport(deps(createFakeAiClient()), id);
    expect((await meetingRow(id)).mapId).toBeNull();
    expect((await reportOf(id)).final).not.toBeNull();
  });

  it("upload meeting gets its map at the final pass", async () => {
    const id = await newMeeting({ status: "done", source: "upload" });
    await setFinals(id, [[0, 5_000, "예산", 0]]);
    const ev = events(id);
    const ai = counted();
    await generateFinalReport(deps(ai.client), id);
    const mapId = (await meetingRow(id)).mapId!;
    expect(mapId).toBeTruthy();
    expect(ev.some((e) => e.type === "status" && e.mapId === mapId)).toBe(true);
    expect(ai.calls[0].prompt).toContain("회의: 주간회의");
  });

  it("deleted meeting map is not recreated by a re-run", async () => {
    const id = await newMeeting({ status: "done", source: "upload" });
    await setFinals(id, [[0, 5_000, "예산", 0]]);
    await generateFinalReport(deps(createFakeAiClient()), id);
    const mapId = (await meetingRow(id)).mapId!;
    await db.update(map).set({ deletedAt: new Date() }).where(eq(map.id, mapId));
    await setFinals(id, [[0, 5_000, "다시 받아쓴 예산", 0]]);
    const spy = spyCollab(env.handle);
    await generateFinalReport(deps(createFakeAiClient(), spy.handle), id);
    expect((await meetingRow(id)).mapId).toBe(mapId);
    expect(spy.log).toEqual([]);
    const maps = await db.select().from(map).where(eq(map.projectId, projectId));
    expect(maps.filter((m) => !m.deletedAt)).toEqual([]);
    expect((await reportOf(id)).finalRuns).toBe(2);
  });

  it("deleting a meeting sends its map to the trash with it (D4)", async () => {
    const id = await newMeeting({ status: "done" });
    const mapId = await withMap(id);
    await deleteMeeting(db, owner, id);
    const [row] = await db.select().from(map).where(eq(map.id, mapId));
    const [m] = await db.select().from(meeting).where(eq(meeting.id, id));
    expect(row.deletedAt).not.toBeNull();
    expect(m.deletedAt).toEqual(row.deletedAt);
  });
});

// ─────────────────────────────────────────────────────────────────────────────── speaker names

describe("meeting AI: speaker names", () => {
  /** Adds a node under `parentText` as `actor` (meeting-ai = AI-owned; any other ai actor = protected), with extra keys. */
  async function addAs(mapId: string, actor: string, parentText: string, text: string, extra: Record<string, unknown> = {}) {
    let id = "";
    await env.handle.editMap(mapId, { userId: actor, kind: "ai" }, (doc) => {
      const nodes = doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
      const parent = [...nodes.values()].find((n) => n.get("text") === parentText)!;
      const m = new Y.Map<unknown>();
      id = crypto.randomUUID();
      const keys = { id, parentId: parent.get("id"), text, order: "z", collapsed: false, color: null, emoji: null, note: "", links: [], ...extra };
      for (const [k, v] of Object.entries(keys)) m.set(k, v);
      nodes.set(id, m);
    });
    return id;
  }

  /** Adds a node from a person's live connection (stamped human). */
  async function addHuman(mapId: string, parentText: string, text: string) {
    const c = env.connect(signCollabToken(TEST_SECRET, owner.id), mapId);
    const nodes = c.doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
    await waitFor(() => [...nodes.values()].some((n) => n.get("text") === parentText), 8000, "client synced");
    const parent = [...nodes.values()].find((n) => n.get("text") === parentText)!;
    const id = crypto.randomUUID();
    c.doc.transact(() => {
      const m = new Y.Map<unknown>();
      const keys = { id, parentId: parent.get("id"), text, order: "y", collapsed: false, color: null, emoji: null, note: "", links: [] };
      for (const [k, v] of Object.entries(keys)) m.set(k, v);
      nodes.set(id, m);
    });
    await waitFor(async () => (await nodeNamed(mapId, text)) !== undefined, 8000, "human node on the server");
    return id;
  }

  const rawNode = async (mapId: string, id: string) => (await liveDoc(mapId)).getMap("nodes").get(id) as Y.Map<unknown>;
  const attendee = async (id: string, name: string) =>
    (await db.query.meetingAttendee.findMany({ where: (a, { eq: e }) => e(a.meetingId, id) })).find((a) => a.name === name)!;

  it("naming speakers replaces 화자n in AI-owned nodes only", async () => {
    const id = await newMeeting({ status: "done" });
    const mapId = await withMap(id);
    const root = "회의: 주간회의";
    const aiNode = await addAs(mapId, MEETING_AI_USER_ID, root, "화자1 예산 제안", { note: "화자1과 화자2가 논의", [FLAG_KEY]: { reason: "숫자 확인" } });
    const wNode = await addAs(mapId, owner.id, root, "화자1 W 정리");
    const humanNode = await addHuman(mapId, root, "화자1 사람 글");
    await db.insert(meetingReport).values({
      meetingId: id,
      interim: { summary: ["화자1 발언"], decisions: [], todos: [] },
      final: { summary: ["화자1이 예산을 제안"], decisions: ["화자2 동의"], todos: [{ task: "화자1 정리", owner: "화자1", due: "금요일" }] },
      review: [{ id: "r1", kind: "flag", segmentId: "s", seq: 0, original: "화자1", reason: "화자1 확인", state: "open" }],
    });
    const kim = await attendee(id, "김철수");
    const ai = counted(
      scripted(() => {
        throw new Error("no AI call");
      }).client,
    );
    // the report is renamed with the mapping (DB only, no AI call)
    await setSpeakerNames(db, owner, id, [{ speaker: 0, attendeeId: kim.id }]);
    const rep = await reportOf(id);
    expect(rep.final).toEqual({ summary: ["김철수이 예산을 제안"], decisions: ["화자2 동의"], todos: [{ task: "김철수 정리", owner: "김철수", due: "금요일" }] });
    expect(rep.interim).toEqual({ summary: ["김철수 발언"], decisions: [], todos: [] });
    // review quotes are matched against segment text: never renamed
    expect(rep.review[0]).toMatchObject({ original: "화자1", reason: "화자1 확인" });

    await renameSpeakersInMap(deps(ai.client), id);
    expect(ai.calls).toHaveLength(0);
    const n = await rawNode(mapId, aiNode);
    expect(n.get("text")).toBe("김철수 예산 제안");
    expect(n.get("note")).toBe("김철수과 화자2가 논의");
    expect(n.get(FLAG_KEY)).toEqual({ reason: "숫자 확인" }); // the red stays
    expect(n.get("editedKind")).toBe("ai");
    expect(n.get("editedBy")).toBe(MEETING_AI_USER_ID);
    expect((await rawNode(mapId, wNode)).get("text")).toBe("화자1 W 정리");
    const h = await rawNode(mapId, humanNode);
    expect(h.get("text")).toBe("화자1 사람 글");
    expect(h.get("editedKind")).toBe("human");
    // nothing left to rename: a second run writes nothing
    const sv = Y.encodeStateVector(await liveDoc(mapId));
    await renameSpeakersInMap(deps(ai.client), id);
    expect(Y.encodeStateVector(await liveDoc(mapId))).toEqual(sv);
  });

  it("화자1 does not match inside 화자12", async () => {
    const id = await newMeeting({ status: "done" });
    const mapId = await withMap(id);
    const node = await addAs(mapId, MEETING_AI_USER_ID, "회의: 주간회의", "화자12와 화자1, 화자10");
    const kim = await attendee(id, "김철수");
    const lee = await attendee(id, "이영희");
    await setSpeakerNames(db, owner, id, [{ speaker: 0, attendeeId: kim.id }, { speaker: 9, attendeeId: lee.id }]);
    await renameSpeakersInMap(deps(null), id);
    expect((await rawNode(mapId, node)).get("text")).toBe("화자12와 김철수, 이영희");
    // names are inserted as plain text ($ patterns stay as they are)
    expect(renameSpeakerTokens("화자1$& 화자2 화자11", new Map([[1, "$1김"]]))).toBe("$1김$& 화자2 화자11");
  });

  it("the map rename is skipped when the meeting map was deleted; the report is still renamed", async () => {
    const id = await newMeeting({ status: "done" });
    const mapId = await withMap(id);
    await addAs(mapId, MEETING_AI_USER_ID, "회의: 주간회의", "화자1 의견");
    await db.insert(meetingReport).values({ meetingId: id, final: { summary: ["화자1 의견"], decisions: [], todos: [] } });
    await db.update(map).set({ deletedAt: new Date() }).where(eq(map.id, mapId));
    const spy = spyCollab(env.handle);
    await setSpeakerNames(db, owner, id, [{ speaker: 0, attendeeId: (await attendee(id, "김철수")).id }]);
    await renameSpeakersInMap({ ...deps(null), collab: spy.handle }, id);
    expect(spy.log).toEqual([]);
    expect((await reportOf(id)).final).toEqual({ summary: ["김철수 의견"], decisions: [], todos: [] });
  });

  it("a final saved between the rename's read and write survives (fix I-1)", async () => {
    const id = await newMeeting({ status: "done" });
    const interim = { summary: ["중간 요약"], decisions: [], todos: [] };
    await db.insert(meetingReport).values({ meetingId: id, interim, final: { summary: ["화자1 옛 요약"], decisions: [], todos: [] } });
    // names saved directly, so only the call below renames
    await db.update(meeting).set({ speakerMap: { "0": (await attendee(id, "김철수")).id } }).where(eq(meeting.id, id));
    const newer = { summary: ["새 최종 요약"], decisions: [], todos: [] };
    let pending: Promise<void> | undefined;
    await renameSpeakersInReport(db, id, {
      afterRead: () => {
        pending = saveFinal(db, id, newer, [], "newer");
      },
    });
    await pending;
    const rep = await reportOf(id);
    expect(rep.final).toEqual(newer);
    expect(rep.finalHash).toBe("newer");
    expect(rep.interim).toEqual(interim);
  });

  it("names saved while the final pass runs reach its report and map branches (M-1)", async () => {
    const id = await newMeeting({ status: "done" });
    const mapId = await withMap(id);
    await setFinals(id, [[0, 5_000, "예산을 봅시다", 0]]);
    const kim = await attendee(id, "김철수");
    const client: AiClient = {
      async generate<T>(req: AiRequest<T>): Promise<T> {
        // the names arrive while the call runs: the prompt still says 화자1, and so does the answer
        await db.update(meeting).set({ speakerMap: { "0": kim.id } }).where(eq(meeting.id, id));
        const root = /\[([^\]]+)\] \(사람\) 회의/.exec(req.prompt)![1];
        req.onUsage?.({ model: req.model, inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 });
        return req.schema.parse({
          report: { summary: ["화자1이 예산 제안"], decisions: [], todos: [] },
          review: [],
          delta: { ...EMPTY_DELTA, add: [{ ref: "a", parent: root, text: "화자1 예산 의견", lines: { from: 1, to: 1 } }] },
        });
      },
    };
    await generateFinalReport(deps(client), id);
    expect((await reportOf(id)).final?.summary).toEqual(["김철수이 예산 제안"]);
    expect(await nodeNamed(mapId, "김철수 예산 의견")).toBeTruthy();
    expect(await nodeNamed(mapId, "화자1 예산 의견")).toBeUndefined();
  });

  it("a rename that would pass the text limit leaves that node as it is (M-3)", async () => {
    const id = await newMeeting({ status: "done" });
    const mapId = await withMap(id);
    const full = `화자1 ${"가".repeat(MAX_TEXT - 4)}`;
    expect(full.length).toBe(MAX_TEXT);
    const big = await addAs(mapId, MEETING_AI_USER_ID, "회의: 주간회의", full);
    const small = await addAs(mapId, MEETING_AI_USER_ID, "회의: 주간회의", "화자1 짧은 글");
    const [longName] = await db.insert(meetingAttendee).values({ meetingId: id, name: "아주 긴 이름의 참석자" }).returning();
    await setSpeakerNames(db, owner, id, [{ speaker: 0, attendeeId: longName.id }]);
    await renameSpeakersInMap(deps(null), id);
    expect((await rawNode(mapId, big)).get("text")).toBe(full);
    expect((await rawNode(mapId, small)).get("text")).toBe("아주 긴 이름의 참석자 짧은 글");
  });
});

describe("meeting review route", () => {
  it("review route is 404 when meetings are disabled", async () => {
    const r = await reviewPOST(
      new Request("http://localhost/api/meetings/m1/review/r1", { method: "POST", body: JSON.stringify({ action: "accept" }) }),
      { params: Promise.resolve({ id: "m1", itemId: "r1" }) },
    );
    expect(r.status).toBe(404);
  });
});

describe("meeting AI: report mail", () => {
  const keys = ["MAIL_FAKE", "SMTP_HOST", "MAIL_FROM", "APP_URL"] as const;
  let saved: Record<string, string | undefined> = {};
  beforeEach(async () => {
    saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    process.env.MAIL_FAKE = "1";
    process.env.APP_URL = "https://mind.example.com";
    await db.update(user).set({ contactEmail: "owner@example.com" }).where(eq(user.id, owner.id));
  });
  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  const mails = () => db.select().from(mailOutbox).where(eq(mailOutbox.kind, "meeting_report"));

  it("a saved final report queues one mail to the creator: title and link only, keyed by the run", async () => {
    const id = await newMeeting({ status: "done", title: "예산 회의" });
    await setFinals(id, [[0, 5_000, "예산은 삼백만 원입니다", 0]]);
    await generateFinalReport(deps(createFakeAiClient()), id);
    const [m] = await mails();
    expect(m).toMatchObject({ userId: owner.id, toAddr: "owner@example.com", dedupeKey: `report:${id}:1` });
    expect(m.subject).toBe(`${brand.mailPrefix}회의 「예산 회의」 보고서가 완성됐어요`);
    expect(m.text).toContain(`https://mind.example.com/meetings/${id}`);
    expect(m.text).not.toContain("삼백만");
    // same transcript → skipped run, no new mail
    await generateFinalReport(deps(createFakeAiClient()), id);
    expect(await mails()).toHaveLength(1);
  });

  it("the creator must still be able to open the meeting: project member or admin, at enqueue and at send", async () => {
    const stub = { sent: [] as unknown[], async sendMail(m: unknown) { this.sent.push(m); } };
    const a = await newMeeting({ status: "done", title: "떠난 회의" });
    const b = await newMeeting({ status: "done", title: "관리자 회의" });
    await setFinals(a, [[0, 5_000, "안건", 0]]);
    await setFinals(b, [[0, 5_000, "안건", 0]]);
    const leave = () => db.delete(projectMember).where(and(eq(projectMember.projectId, projectId), eq(projectMember.userId, owner.id)));
    // left the project before the report → nothing queued
    await leave();
    await generateFinalReport(deps(createFakeAiClient()), a);
    expect(await mails()).toHaveLength(0);
    // admin without membership → queued (admins open every meeting)
    await db.update(user).set({ role: "admin" }).where(eq(user.id, owner.id));
    await generateFinalReport(deps(createFakeAiClient()), b);
    expect(await mails()).toHaveLength(1);
    // queued as a member, removed before the send → dead, nothing sent
    await db.update(user).set({ role: "user" }).where(eq(user.id, owner.id));
    await db.delete(mailOutbox);
    await db.insert(projectMember).values({ projectId, userId: owner.id, role: "owner" });
    const c = await newMeeting({ status: "done", title: "보낼 회의" });
    await setFinals(c, [[0, 5_000, "안건", 0]]);
    await generateFinalReport(deps(createFakeAiClient()), c);
    expect(await mails()).toHaveLength(1);
    await leave();
    expect(await runOutboxOnce(db, stub)).toEqual({ sent: 0, retried: 0, dead: 1 });
    expect(stub.sent).toHaveLength(0);
  });

  it("a failed final report queues nothing; mail off queues nothing", async () => {
    const id = await newMeeting({ status: "done", source: "upload" });
    await setFinals(id, [[0, 5_000, "예산", 0]]);
    const failing: AiClient = { async generate() { throw new Error("model down"); } };
    await expect(generateFinalReport(deps(failing), id)).rejects.toMatchObject({ code: "AI_FAILED" });
    expect(await mails()).toHaveLength(0);
    delete process.env.MAIL_FAKE;
    await generateFinalReport(deps(createFakeAiClient()), id);
    expect((await reportOf(id)).final).toBeTruthy();
    expect(await mails()).toHaveLength(0);
  });
});


// ─────────────────────────────────────────────────────────────── 음성회의로 전환 (adopted map)

describe("meeting AI on an adopted map", () => {
  /** An existing map with a human node 「사람 메모」 carrying a span from an earlier meeting, and a meeting on it. */
  async function adopted() {
    const mapId = (await createMap(db, owner.id, { projectId, title: "기존 맵", templateKey: "blank" })).id;
    const doc = new Y.Doc();
    fromOutline(doc, ["- 기존 맵", "  - 사람 메모"].join("\n"));
    const human = flat(getTree(doc)).find((n) => n.text === "사람 메모")!;
    (doc.getMap("nodes").get(human.id) as Y.Map<unknown>).set(SPAN_KEY, { startMs: 5, endMs: 9 });
    await db.update(map).set({ ydoc: Buffer.from(Y.encodeStateAsUpdate(doc)) }).where(eq(map.id, mapId));
    const m = await createMeeting(db, owner, { projectId, title: "회의", source: "live", attendees: [], mapId });
    await db.update(meeting).set({ status: "recording", startedAt: new Date() }).where(eq(meeting.id, m.id));
    const root = getTree(doc).id;
    return { id: m.id, mapId, root, human: human.id };
  }
  const add = (root: string, text: string) => ({ ...EMPTY_DELTA, add: [{ ref: "a", parent: root, text, lines: [1, 1] as [number, number] }] });
  const versions = async (mapId: string) => db.select().from(mapVersion).where(eq(mapVersion.mapId, mapId));

  it("saves one 회의 전 version before the first write, clears old spans, keeps human text", async () => {
    const a = await adopted();
    const spans = { lineSpans: [{ startMs: 100, endMs: 200 }] };
    await writeMeetingMap(deps(null), a.id, add(a.root, "첫 추가"), { ...spans, mode: "live" });
    await writeMeetingMap(deps(null), a.id, add(a.root, "둘째 추가"), { ...spans, mode: "final" });
    const vs = await versions(a.mapId);
    expect(vs.map((v) => v.label)).toEqual([ADOPT_VERSION_LABEL]);
    expect(vs[0].createdBy).toBe(MEETING_AI_USER_ID);
    expect((await meetingRow(a.id)).adoptSnapshotAt).not.toBeNull();
    const doc = await liveDoc(a.mapId);
    const human = doc.getMap("nodes").get(a.human) as Y.Map<unknown>;
    expect(human.get("text")).toBe("사람 메모");
    expect(human.get(SPAN_KEY) ?? null).toBeNull();
    expect(await texts(a.mapId)).toEqual(expect.arrayContaining(["첫 추가", "둘째 추가"]));
    expect((await nodeNamed(a.mapId, "첫 추가"))!.meetingSpan).toEqual({ startMs: 100, endMs: 200 });
  });

  it("a meeting that made its own map saves no such version", async () => {
    const id = await newMeeting();
    const mapId = await withMap(id);
    await writeMeetingMap(deps(null), id, add(getTree(await liveDoc(mapId)).id, "추가"), { lineSpans: [{ startMs: 0, endMs: 1 }], mode: "live" });
    expect((await versions(mapId)).filter((v) => v.label === ADOPT_VERSION_LABEL)).toEqual([]);
  });

  it("a deleted adopted meeting no longer writes to the map it left behind", async () => {
    const a = await adopted();
    await db.update(meeting).set({ deletedAt: new Date() }).where(eq(meeting.id, a.id));
    expect(await writeMeetingMap(deps(null), a.id, add(a.root, "늦은 추가"), { lineSpans: [{ startMs: 0, endMs: 1 }], mode: "final" })).toBeNull();
    expect(await texts(a.mapId)).not.toContain("늦은 추가");
    expect(await versions(a.mapId)).toEqual([]);
  });

  it("an adopted map trashed before the first write: no write, no version", async () => {
    const a = await adopted();
    // (softDeleteMap refuses while the meeting records; the guard under test only reads map.deletedAt)
    await db.update(map).set({ deletedAt: new Date() }).where(eq(map.id, a.mapId));
    expect(await writeMeetingMap(deps(null), a.id, add(a.root, "추가"), { lineSpans: [{ startMs: 0, endMs: 1 }], mode: "live" })).toBeNull();
    expect(await versions(a.mapId)).toEqual([]);
  });
});
