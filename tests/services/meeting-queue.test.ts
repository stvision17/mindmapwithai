import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, asc, eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { meeting, meetingReport, meetingSegment, projectMember } from "@/server/db/schema";
import {
  carrySpeakerNames, createMeeting, deleteMeeting, JOB_FAILED_MESSAGE, REPORT_FAILED_MESSAGE, REPORT_LIMIT_MESSAGE, replaceFinalSegments,
  requestTranscription, STT_DOWN_MESSAGE,
} from "@/server/meetings/service";
import { startMeetingQueue } from "@/server/meetings/queue";
import { ASSEMBLY_RETRY_ERROR, createMeetingAudioServer, type MeetingAudioHandle } from "@/server/meetings/audio-socket";
import {
  createFakeSttClient, SttHttpError, type SttClient, type SttJobRequest, type SttJobStatus,
} from "@/server/meetings/stt-client";
import { assembleWav, meetingDir, storeChunk } from "@/server/meetings/files";
import { subscribe, type MeetingEvent } from "@/server/meetings/events";
import { getRuntime } from "@/server/runtime";
import { AppError } from "@/server/errors";
import { FEATURE_OFF_MESSAGES } from "@/server/authz/features";
import { POST } from "@/app/api/meetings/[id]/transcribe/route";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser } from "../helpers/fixtures";
import { waitFor } from "../helpers/collab";

const SEC = 32000;
let db: DB;
let owner: SessionUser;
let viewer: SessionUser;
let projectId: string;
let dir: string;
const stops: (() => Promise<void>)[] = [];
const unsubs: (() => void)[] = [];

const DONE: SttJobStatus = {
  state: "done",
  progress: 100,
  speakers: 2,
  segments: [
    { startMs: 0, endMs: 1000, text: "최종 문장 1", speaker: 0 },
    { startMs: 1000, endMs: 2000, text: "최종 문장 2", speaker: 1 },
  ],
};

/** Fake STT whose health and job states the test drives. */
function ctlStt(o: { autoDone?: boolean } = {}) {
  const ctl = {
    healthy: true,
    autoDone: o.autoDone ?? true,
    starts: [] as { id: string; req: SttJobRequest; bytes: number }[],
    state: new Map<string, SttJobStatus | "lost">(),
    open: new Set<string>(),
    maxOpen: 0,
    /** Finishes the newest job. */
    finish(s: SttJobStatus = DONE) {
      ctl.state.set(ctl.starts[ctl.starts.length - 1].id, s);
    },
  };
  let n = 0;
  const stt: SttClient = {
    async health() {
      return ctl.healthy;
    },
    openLive: () => Promise.reject(new Error("no live in queue tests")),
    async startJob(req) {
      if (!ctl.healthy) throw new Error("connect ECONNREFUSED 127.0.0.1:9095");
      const id = `j${++n}`;
      const bytes = (await fs.stat(req.audioPath)).size;
      ctl.starts.push({ id, req, bytes });
      ctl.state.set(id, ctl.autoDone ? DONE : { state: "transcribing", progress: 0 });
      ctl.open.add(id);
      ctl.maxOpen = Math.max(ctl.maxOpen, ctl.open.size);
      return id;
    },
    async getJob(id) {
      if (!ctl.healthy) throw new Error("connect ECONNREFUSED 127.0.0.1:9095");
      const s = ctl.state.get(id);
      if (!s || s === "lost") {
        ctl.open.delete(id);
        throw new SttHttpError(404, `/jobs/${id}`);
      }
      if (s.state === "done" || s.state === "failed") ctl.open.delete(id);
      return s;
    },
  };
  return { stt, ctl };
}

type QueueDeps = Parameters<typeof startMeetingQueue>[0];
function start(stt: SttClient, over: Partial<QueueDeps> = {}) {
  const q = startMeetingQueue({ db, stt, pollMs: 30, jobPollMs: 10, dbRetryMs: 20, ...over });
  stops.push(() => q.stop());
  return q;
}

const row = async (id: string) => (await db.select().from(meeting).where(eq(meeting.id, id)))[0];
const segs = (id: string, kind: "live" | "final") =>
  db.select().from(meetingSegment)
    .where(and(eq(meetingSegment.meetingId, id), eq(meetingSegment.kind, kind)))
    .orderBy(asc(meetingSegment.seq));
const events = (id: string) => {
  const list: MeetingEvent[] = [];
  unsubs.push(subscribe(id, (e) => void list.push(e)));
  return list;
};
const statusOf = (id: string, s: string) => waitFor(async () => (await row(id)).status === s, 8000, `status ${s}`);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A meeting with audio.wav on disk (n seconds) and the given status. */
async function queuedMeeting(o: { attendees?: string[]; status?: string; title?: string; seconds?: number } = {}) {
  const m = await createMeeting(db, owner, {
    projectId,
    title: o.title ?? "회의",
    source: "live",
    attendees: (o.attendees ?? ["김철수", "이영희"]).map((name) => ({ name })),
  });
  const n = o.seconds ?? 2;
  for (let s = 0; s < n; s++) await storeChunk(m.id, s, Buffer.alloc(SEC, s + 1));
  await assembleWav(m.id, n - 1);
  await db.update(meeting)
    .set({ status: (o.status ?? "queued") as never, endedAt: new Date(), lastSeq: n - 1, durationMs: n * 1000 })
    .where(eq(meeting.id, m.id));
  return m.id;
}

/** Fails the first `n` calls of `select` / `update` like a Postgres that is not up yet. */
function flakyDb(n: number): DB {
  let left = n;
  return new Proxy(db, {
    get(t, p) {
      const v = Reflect.get(t, p) as unknown;
      if ((p === "select" || p === "update") && left > 0) {
        return () => {
          left -= 1;
          throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });
        };
      }
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  }) as DB;
}

/** Calls `onDone` right before any `update ... set({ status: "done" })` reaches the DB. */
function hookDone(onDone: () => void): DB {
  return new Proxy(db, {
    get(t, p) {
      const v = Reflect.get(t, p) as unknown;
      if (p === "update") {
        return (tbl: Parameters<DB["update"]>[0]) => {
          const b = t.update(tbl);
          const set = b.set.bind(b);
          (b as { set: unknown }).set = (vals: Record<string, unknown>) => {
            if (vals?.status === "done") onDone();
            return set(vals as never);
          };
          return b;
        };
      }
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  }) as DB;
}

beforeEach(async () => {
  db = await createTestDb();
  const u = await createUser(db, { username: `owner_${Math.random().toString(36).slice(2, 7)}` });
  owner = { id: u.id, username: u.username!, nickname: u.name, role: "user", mustChangePassword: false, theme: "white" };
  const v = await createUser(db, { username: `viewer_${Math.random().toString(36).slice(2, 7)}` });
  viewer = { id: v.id, username: v.username!, nickname: v.name, role: "user", mustChangePassword: false, theme: "white" };
  projectId = (await createProjectFor(db, owner.id, "P")).id;
  await db.insert(projectMember).values({ projectId, userId: viewer.id, role: "viewer" });
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "meet-q-"));
  process.env.MEETING_DIR = dir;
});

afterEach(async () => {
  for (const off of unsubs.splice(0)) off();
  for (const s of stops.splice(0)) await s();
  getRuntime().onRecordingFinished = () => {};
  delete process.env.MEETING_DIR;
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe("meeting final-pass queue", () => {
  it("runs queued meeting to done with final segments and speakers", async () => {
    const { stt, ctl } = ctlStt({ autoDone: false });
    const id = await queuedMeeting();
    await db.update(meeting).set({ speakerMap: { "0": "someone" } }).where(eq(meeting.id, id));
    const ev = events(id);
    const transcribed: string[] = [];
    start(stt, { onTranscribed: async (m) => void transcribed.push(m) });
    await waitFor(() => ctl.starts.length === 1, 8000, "job started");
    ctl.state.set(ctl.starts[0].id, { state: "transcribing", progress: 40 });
    await waitFor(async () => (await row(id)).progress === 40, 8000, "progress 40");
    expect((await row(id)).status).toBe("transcribing");
    ctl.state.set(ctl.starts[0].id, { state: "diarizing", progress: 90 });
    await statusOf(id, "diarizing");
    ctl.finish();
    await statusOf(id, "done");

    const m = await row(id);
    expect(m.error).toBeNull();
    expect(m.speakerMap).toEqual({});
    expect(transcribed).toEqual([id]);
    const fin = await segs(id, "final");
    expect(fin.map((s) => [s.text, s.speaker])).toEqual([["최종 문장 1", 0], ["최종 문장 2", 1]]);
    const statuses = ev.filter((e) => e.type === "status").map((e) => (e as { status: string }).status);
    expect(statuses).toEqual(expect.arrayContaining(["transcribing", "diarizing", "reporting", "done"]));
    expect(ev.some((e) => e.type === "final" && e.segments.every((s) => s.kind === "final"))).toBe(true);
    // the job got the attendee names, the admin model and a copy of the audio
    const { req } = ctl.starts[0];
    expect(req.hotwords).toEqual(["김철수", "이영희"]);
    expect(req.model).toBe("large-v3-turbo");
    expect(path.isAbsolute(req.audioPath)).toBe(true);
  });

  it("queued job waits while STT is down and runs when it returns", async () => {
    const { stt, ctl } = ctlStt();
    ctl.healthy = false;
    const id = await queuedMeeting();
    const ev = events(id);
    start(stt);
    await waitFor(async () => (await row(id)).error === STT_DOWN_MESSAGE, 8000, "stt down error");
    expect((await row(id)).status).toBe("queued");
    expect(ev.some((e) => e.type === "status" && e.status === "queued" && e.error === STT_DOWN_MESSAGE)).toBe(true);
    await pause(100); // several retries
    expect(ctl.starts).toHaveLength(0);
    ctl.healthy = true;
    await statusOf(id, "done");
    expect((await row(id)).error).toBeNull();
  });

  it("one job at a time in creation order", async () => {
    const { stt, ctl } = ctlStt({ autoDone: false });
    const a = await queuedMeeting({ title: "A" });
    await pause(5);
    const b = await queuedMeeting({ title: "B" });
    // B is touched later but A was created first
    await db.update(meeting).set({ progress: 0 }).where(eq(meeting.id, a));
    start(stt);
    await waitFor(() => ctl.starts.length === 1, 8000, "first job");
    expect(ctl.starts[0].req.audioPath).toContain(a);
    await pause(80);
    expect(ctl.starts).toHaveLength(1);
    expect((await row(b)).status).toBe("queued");
    ctl.finish();
    await waitFor(() => ctl.starts.length === 2, 8000, "second job");
    expect(ctl.starts[1].req.audioPath).toContain(b);
    ctl.finish();
    await statusOf(b, "done");
    expect(ctl.maxOpen).toBe(1);
  });

  it("stuck transcribing is requeued on start", async () => {
    const { stt, ctl } = ctlStt();
    const id = await queuedMeeting({ status: "transcribing" });
    const r = await queuedMeeting({ status: "reporting" });
    start(stt);
    await statusOf(id, "done");
    await statusOf(r, "done");
    expect(ctl.starts).toHaveLength(2);
  });

  it("a reorganize cut off by a restart ends done (no re-STT): its saved outcome, else completion failed (Fable S2)", async () => {
    const { stt, ctl } = ctlStt();
    const at = new Date().toISOString();
    const cut = await queuedMeeting({ status: "reporting" });
    await db.insert(meetingReport).values({ meetingId: cut, completion: { state: "running", prev: null, at } });
    const saved = await queuedMeeting({ status: "reporting" });
    const result = { state: "done", versionId: "v1", categories: 1, moved: 0, merged: 0, renamed: 0, at } as const;
    await db.insert(meetingReport).values({ meetingId: saved, completion: { state: "running", prev: null, result, at } });
    start(stt);
    await statusOf(cut, "done");
    await statusOf(saved, "done");
    await new Promise((r) => setTimeout(r, 100));
    expect(ctl.starts).toHaveLength(0);
    const rep = async (id: string) => (await db.select().from(meetingReport).where(eq(meetingReport.meetingId, id)))[0];
    expect((await rep(cut)).completion).toMatchObject({ state: "failed" });
    expect((await rep(saved)).completion).toEqual(result);
    expect((await row(cut)).error).toBeNull();
  });

  it("job failure marks meeting failed with message", async () => {
    const { stt, ctl } = ctlStt({ autoDone: false });
    const id = await queuedMeeting();
    start(stt);
    await waitFor(() => ctl.starts.length === 1, 8000, "job");
    ctl.finish({ state: "failed", progress: 10, error: "boom" });
    await statusOf(id, "failed");
    expect((await row(id)).error).toBe(JOB_FAILED_MESSAGE);
  });

  it("raw job error is not shown", async () => {
    const raw = "CUDA out of memory. Tried to allocate 2.00 GiB at C:\\stt\\gpu.py:592";
    const { stt, ctl } = ctlStt({ autoDone: false });
    const id = await queuedMeeting();
    const ev = events(id);
    start(stt);
    await waitFor(() => ctl.starts.length === 1, 8000, "job");
    ctl.finish({ state: "failed", progress: 10, error: raw });
    await statusOf(id, "failed");
    const m = await row(id);
    expect(m.error).toBe(JOB_FAILED_MESSAGE);
    expect(m.error).not.toContain("CUDA");
    expect(JSON.stringify(ev)).not.toContain("CUDA");
    expect(ev.some((e) => e.type === "status" && e.status === "failed" && e.error === JOB_FAILED_MESSAGE)).toBe(true);
  });

  it("transcribe request requeues a done meeting and keeps live segments", async () => {
    const { stt, ctl } = ctlStt();
    const id = await queuedMeeting({ status: "done" });
    await db.insert(meetingSegment).values([
      { meetingId: id, kind: "live", seq: 0, startMs: 0, endMs: 1000, text: "실시간 1" },
      { meetingId: id, kind: "final", seq: 0, startMs: 0, endMs: 1000, text: "옛 최종", speaker: 0 },
    ]);
    const q = start(stt);
    getRuntime().onRecordingFinished = q.kick;
    await pause(60);
    expect(ctl.starts).toHaveLength(0); // done meetings are not picked up by themselves

    await expect(requestTranscription(db, viewer, id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await requestTranscription(db, owner, id);
    await waitFor(() => ctl.starts.length === 1, 8000, "job");
    await statusOf(id, "done");
    expect((await segs(id, "live")).map((s) => s.text)).toEqual(["실시간 1"]);
    expect((await segs(id, "final")).map((s) => s.text)).toEqual(["최종 문장 1", "최종 문장 2"]);
  });

  it("transcribe request: processing → CONFLICT; queued is accepted; no audio → VALIDATION", async () => {
    const { stt, ctl } = ctlStt({ autoDone: false });
    ctl.healthy = false;
    const id = await queuedMeeting();
    start(stt);
    await requestTranscription(db, owner, id); // queued with STT down: a nudge, nothing changes
    expect((await row(id)).status).toBe("queued");
    await db.update(meeting).set({ status: "transcribing" }).where(eq(meeting.id, id));
    await expect(requestTranscription(db, owner, id)).rejects.toMatchObject({ code: "CONFLICT" });

    const none = (await createMeeting(db, owner, { projectId, title: "빈", source: "live", attendees: [] })).id;
    await db.update(meeting).set({ status: "failed", error: ASSEMBLY_RETRY_ERROR }).where(eq(meeting.id, none));
    await expect(requestTranscription(db, owner, none)).rejects.toMatchObject({ code: "VALIDATION" });
    expect((await row(none)).error).toBe(ASSEMBLY_RETRY_ERROR); // keeps taking late chunks
  });

  it("one attendee sends maxSpeakers null; three send 3", async () => {
    const { stt, ctl } = ctlStt();
    const one = await queuedMeeting({ attendees: ["김철수"] });
    start(stt);
    await statusOf(one, "done");
    const three = await queuedMeeting({ attendees: ["가", "나", "다"] });
    getRuntime().onRecordingFinished?.(three);
    await statusOf(three, "done");
    expect(ctl.starts.map((s) => s.req.maxSpeakers)).toEqual([null, 3]);
  });

  it("job 404 after STT restart resubmits", async () => {
    const { stt, ctl } = ctlStt({ autoDone: false });
    const id = await queuedMeeting();
    start(stt);
    await waitFor(() => ctl.starts.length === 1, 8000, "job");
    ctl.state.set(ctl.starts[0].id, "lost");
    await waitFor(() => ctl.starts.length === 2, 8000, "resubmitted");
    expect((await row(id)).status).not.toBe("failed");
    expect(ctl.starts[1].req.audioPath).toBe(ctl.starts[0].req.audioPath);
    ctl.finish();
    await statusOf(id, "done");
  });

  it("STT going away mid-job sends the meeting back to queued, not failed", async () => {
    const { stt, ctl } = ctlStt({ autoDone: false });
    const id = await queuedMeeting();
    start(stt);
    await waitFor(() => ctl.starts.length === 1, 8000, "job");
    ctl.healthy = false;
    await waitFor(async () => (await row(id)).error === STT_DOWN_MESSAGE, 8000, "back to queued");
    expect((await row(id)).status).toBe("queued");
    ctl.healthy = true;
    ctl.autoDone = true;
    ctl.state.clear(); // the restarted service lost the job
    await statusOf(id, "done");
  });

  it("kick while transcribing runs once more after, not twice", async () => {
    const { stt, ctl } = ctlStt({ autoDone: false });
    const id = await queuedMeeting();
    const transcribed: string[] = [];
    const q = start(stt, { onTranscribed: async (m) => void transcribed.push(m) });
    await waitFor(() => ctl.starts.length === 1, 8000, "job");
    q.kick(id);
    q.kick(id);
    q.kick(id);
    await pause(50);
    expect(ctl.starts).toHaveLength(1);
    ctl.finish();
    await waitFor(() => ctl.starts.length === 2, 8000, "rerun");
    ctl.finish();
    await statusOf(id, "done");
    await pause(100);
    expect(ctl.starts).toHaveLength(2);
    expect(ctl.maxOpen).toBe(1);
    expect(transcribed).toEqual([id]); // the report is written once, after the last run
  });

  it("job reads job.wav; re-assembly during a job succeeds", async () => {
    const { stt, ctl } = ctlStt({ autoDone: false });
    const id = await queuedMeeting({ seconds: 2 });
    start(stt);
    await waitFor(() => ctl.starts.length === 1, 8000, "job");
    const jobPath = ctl.starts[0].req.audioPath;
    const audio = path.join(meetingDir(id), "audio.wav");
    expect(path.resolve(jobPath)).not.toBe(path.resolve(audio));
    expect(ctl.starts[0].bytes).toBe(44 + 2 * SEC);
    // the job holds its file open; a late chunk re-assembles audio.wav meanwhile
    const fh = await fs.open(jobPath, "r");
    try {
      await storeChunk(id, 2, Buffer.alloc(SEC, 9));
      const r = await assembleWav(id, 2);
      expect(r.durationMs).toBe(3000);
    } finally {
      await fh.close();
    }
    ctl.finish();
    await statusOf(id, "done");
    await waitFor(async () => !(await fs.stat(jobPath).catch(() => null)), 8000, "job copy removed");
  });

  it("audio.wav missing → failed with the Korean copy", async () => {
    const { stt } = ctlStt();
    const id = await queuedMeeting();
    await fs.rm(path.join(meetingDir(id), "audio.wav"));
    start(stt);
    await statusOf(id, "failed");
    expect((await row(id)).error).toMatch(/[가-힣]/);
  });

  it("report failure keeps the transcript: done with error", async () => {
    const { stt } = ctlStt();
    const id = await queuedMeeting();
    start(stt, { onTranscribed: async () => { throw new Error("AI exploded: sk-raw"); } });
    await statusOf(id, "done");
    expect((await row(id)).error).toBe(REPORT_FAILED_MESSAGE);
    expect(await segs(id, "final")).toHaveLength(2);
  });

  it("a report refused with FEATURE_OFF ends done with that message (no stuck status)", async () => {
    const { stt } = ctlStt();
    const id = await queuedMeeting();
    start(stt, { onTranscribed: async () => { throw new AppError("FEATURE_OFF", FEATURE_OFF_MESSAGES.meeting); } });
    await statusOf(id, "done");
    expect((await row(id)).error).toBe(FEATURE_OFF_MESSAGES.meeting);
    expect(await segs(id, "final")).toHaveLength(2);
  });

  it("a note returned by the report (e.g. the regeneration bound) is the done meeting's error", async () => {
    const { stt } = ctlStt();
    const id = await queuedMeeting();
    start(stt, { onTranscribed: async () => ({ note: REPORT_LIMIT_MESSAGE }) });
    await statusOf(id, "done");
    expect((await row(id)).error).toBe(REPORT_LIMIT_MESSAGE);
  });

  it("a meeting deleted during its job is dropped and its files removed", async () => {
    const { stt, ctl } = ctlStt({ autoDone: false });
    const id = await queuedMeeting();
    start(stt);
    await waitFor(() => ctl.starts.length === 1, 8000, "job");
    await deleteMeeting(db, owner, id);
    ctl.finish();
    await pause(150);
    const m = await row(id);
    expect(m.deletedAt).not.toBeNull();
    expect(m.status).not.toBe("done");
    expect(await segs(id, "final")).toHaveLength(0);
    await waitFor(async () => !(await fs.stat(meetingDir(id)).catch(() => null)), 8000, "folder removed");
  });

  it("start retries while the DB is not ready", async () => {
    const { stt } = ctlStt();
    const id = await queuedMeeting({ status: "transcribing" });
    start(stt, { db: flakyDb(3) });
    await statusOf(id, "done");
  });

  it("a failed re-run keeps a finished meeting done with the note (R16b)", async () => {
    const { stt, ctl } = ctlStt({ autoDone: false });
    const id = await queuedMeeting({ status: "done" });
    await db.insert(meetingSegment).values({ meetingId: id, kind: "final", seq: 0, startMs: 0, endMs: 1000, text: "옛 최종", speaker: 0 });
    start(stt);
    await requestTranscription(db, owner, id);
    await waitFor(() => ctl.starts.length === 1, 8000, "job");
    ctl.finish({ state: "failed", progress: 5, error: "raw boom" });
    await waitFor(async () => (await row(id)).error === JOB_FAILED_MESSAGE, 8000, "note");
    expect((await row(id)).status).toBe("done");
    expect((await segs(id, "final")).map((g) => g.text)).toEqual(["옛 최종"]);
  });

  it("a job with no progress for 30 min is given up and the next meeting runs (I-1)", async () => {
    let clock = Date.UTC(2026, 10, 29, 3, 0, 0);
    const { stt, ctl } = ctlStt({ autoDone: false });
    const a = await queuedMeeting({ title: "A" });
    await pause(5);
    const b = await queuedMeeting({ title: "B" });
    start(stt, { now: () => new Date(clock), jobStallMs: 30 * 60_000 });
    await waitFor(() => ctl.starts.length === 1, 8000, "job A");
    clock += 20 * 60_000;
    ctl.state.set(ctl.starts[0].id, { state: "transcribing", progress: 10 }); // progress resets the clock
    await waitFor(async () => (await row(a)).progress === 10, 8000, "progress");
    clock += 20 * 60_000;
    await pause(60);
    expect((await row(a)).status).toBe("transcribing");
    clock += 11 * 60_000; // 31 min since the last change
    await statusOf(a, "failed");
    expect((await row(a)).error).toBe(JOB_FAILED_MESSAGE);
    await waitFor(() => ctl.starts.length === 2, 8000, "job B");
    expect(ctl.starts[1].req.audioPath).toContain(b);
  });

  it("a kick racing the final done write still reruns (I-3)", async () => {
    const { stt, ctl } = ctlStt();
    const id = await queuedMeeting();
    let fired = false;
    const q: ReturnType<typeof start> = start(stt, {
      db: hookDone(() => {
        if (fired) return;
        fired = true;
        q.kick(id);
      }),
    });
    await waitFor(() => ctl.starts.length === 2, 8000, "rerun after the racing kick");
    await statusOf(id, "done");
  });

  it("stop returns promptly while a job is running", async () => {
    const { stt, ctl } = ctlStt({ autoDone: false });
    await queuedMeeting();
    const q = startMeetingQueue({ db, stt, pollMs: 30, jobPollMs: 10, dbRetryMs: 20 });
    await waitFor(() => ctl.starts.length === 1, 8000, "job");
    const t = Date.now();
    await q.stop();
    expect(Date.now() - t).toBeLessThan(1000);
  });
});

describe("restart recovery (audio socket)", () => {
  let handle: MeetingAudioHandle | null = null;
  afterEach(async () => {
    await handle?.destroy();
    handle = null;
  });
  const startAudio = (d: DB = db, finished: string[] = []) => {
    handle = createMeetingAudioServer({
      db: d, stt: createFakeSttClient(), secret: "test-secret-test-secret-test-secret-1234",
      onRecordingFinished: (id) => void finished.push(id), tickMs: 20, dbRetryMs: 20,
    });
    return finished;
  };

  async function endedRecording(status: "recording" | "failed", lastSeq: number, seqs: number[]) {
    const m = await createMeeting(db, owner, { projectId, title: "회의", source: "live", attendees: [] });
    for (const s of seqs) await storeChunk(m.id, s, Buffer.alloc(SEC, s + 1));
    await db.update(meeting).set({
      status, startedAt: new Date(Date.now() - 60_000), endedAt: new Date(), lastSeq,
      error: status === "failed" ? ASSEMBLY_RETRY_ERROR : null,
    }).where(eq(meeting.id, m.id));
    return m.id;
  }

  it("restart re-assembles recording-with-endedAt using stored lastSeq", async () => {
    // chunk 9 is on disk past the stored lastSeq (4): the recording ends at 4, 3 and 4 are gaps
    const id = await endedRecording("recording", 4, [0, 1, 2, 9]);
    const finished = startAudio();
    await statusOf(id, "queued");
    const m = await row(id);
    expect(m.durationMs).toBe(5000);
    expect(m.lastSeq).toBe(4);
    expect(m.hasGaps).toBe(true);
    expect((await fs.stat(path.join(meetingDir(id), "audio.wav"))).size).toBe(44 + 5 * SEC);
    expect(finished).toEqual([id]);
  });

  it("restart re-assembles a meeting whose assembly had failed", async () => {
    const id = await endedRecording("failed", 2, [0, 1, 2]);
    startAudio();
    await statusOf(id, "queued");
    expect((await row(id)).error).toBeNull();
    expect((await row(id)).durationMs).toBe(3000);
  });

  it("restart recovery retries while the DB is not ready", async () => {
    const id = await endedRecording("recording", 1, [0, 1]);
    startAudio(flakyDb(3));
    await statusOf(id, "queued");
  });

  it("a late chunk acked after done is assembled after a restart (I-2)", async () => {
    const id = await queuedMeeting({ status: "done", seconds: 2 });
    await pause(30);
    await storeChunk(id, 2, Buffer.alloc(SEC, 7)); // acked, then the server died before re-assembling
    await db.update(meeting).set({ lastSeq: 2 }).where(eq(meeting.id, id));
    const finished = startAudio();
    await statusOf(id, "queued");
    expect((await row(id)).durationMs).toBe(3000);
    expect(finished).toEqual([id]);
  });

  it("a stored lastSeq past the assembled audio is re-assembled after a restart (I-2)", async () => {
    const id = await queuedMeeting({ status: "done", seconds: 2 });
    await db.update(meeting).set({ lastSeq: 4 }).where(eq(meeting.id, id));
    startAudio();
    await statusOf(id, "queued");
    const m = await row(id);
    expect(m.durationMs).toBe(5000);
    expect(m.hasGaps).toBe(true);
  });

  it("an untouched done meeting is left alone at restart", async () => {
    const id = await queuedMeeting({ status: "done", seconds: 2 });
    const finished = startAudio();
    await pause(150);
    expect((await row(id)).status).toBe("done");
    expect(finished).toEqual([]);
  });
});

describe("speaker names carried across a re-run (R16a)", () => {
  const old = [
    { startMs: 0, endMs: 1000, speaker: 0 },
    { startMs: 1000, endMs: 2000, speaker: 1 },
  ];
  const names = { "0": "attA", "1": "attB" };

  it("names survive a re-run with the same clusters", async () => {
    const id = await queuedMeeting({ status: "done" });
    await replaceFinalSegments(db, id, old.map((g) => ({ ...g, text: "x" })));
    await db.update(meeting).set({ speakerMap: names }).where(eq(meeting.id, id));
    // the new diarization numbers the same two people the other way round
    await replaceFinalSegments(db, id, [
      { startMs: 0, endMs: 1000, text: "a", speaker: 1 },
      { startMs: 1000, endMs: 2000, text: "b", speaker: 0 },
    ]);
    expect((await row(id)).speakerMap).toEqual({ "1": "attA", "0": "attB" });
  });

  it("a new speaker appearing only in the late tail stays unnamed", () => {
    const next = [...old, { startMs: 2000, endMs: 3000, speaker: 2 }];
    expect(carrySpeakerNames(old, names, next)).toEqual({ "0": "attA", "1": "attB" });
  });

  it("two new speakers mapping to one old speaker both get the name", () => {
    const next = [
      { startMs: 0, endMs: 1000, speaker: 0 },
      { startMs: 1000, endMs: 2000, speaker: 1 },
    ];
    expect(carrySpeakerNames([{ startMs: 0, endMs: 2000, speaker: 0 }], { "0": "attA" }, next)).toEqual({ "0": "attA", "1": "attA" });
  });

  it("less than half of the talk time over a named speaker stays unnamed; no old map → {}", () => {
    const o = [{ startMs: 0, endMs: 1000, speaker: 0 }, { startMs: 1000, endMs: 3000, speaker: 1 }];
    expect(carrySpeakerNames(o, { "0": "attA" }, [{ startMs: 800, endMs: 2000, speaker: 5 }])).toEqual({});
    expect(carrySpeakerNames(o, {}, [{ startMs: 0, endMs: 1000, speaker: 0 }])).toEqual({});
  });
});

describe("transcribe route", () => {
  it("transcribe route is 404 when meetings are disabled", async () => {
    const saved = { fake: process.env.STT_FAKE, on: process.env.MEETINGS_ENABLED };
    delete process.env.STT_FAKE;
    delete process.env.MEETINGS_ENABLED;
    try {
      const r = await POST(new Request("http://localhost/api/meetings/m1/transcribe", { method: "POST" }), {
        params: Promise.resolve({ id: "m1" }),
      });
      expect(r.status).toBe(404);
    } finally {
      if (saved.fake !== undefined) process.env.STT_FAKE = saved.fake;
      if (saved.on !== undefined) process.env.MEETINGS_ENABLED = saved.on;
    }
  });
});
