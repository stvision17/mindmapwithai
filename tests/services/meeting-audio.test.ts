import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { and, asc, eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { meeting, meetingSegment } from "@/server/db/schema";
import { createMeeting } from "@/server/meetings/service";
import {
  ASSEMBLY_RETRY_ERROR, createMeetingAudioServer, type MeetingAudioHandle, type MeetingAudioDeps,
} from "@/server/meetings/audio-socket";
import { issueAudioToken, signMeetingToken } from "@/server/meetings/audio-auth";
import { createFakeSttClient, type LiveStt, type SttClient } from "@/server/meetings/stt-client";
import { assembleWav, meetingDir, storeChunk } from "@/server/meetings/files";
import { subscribe, type MeetingEvent } from "@/server/meetings/events";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser, grantFeatures } from "../helpers/fixtures";
import { setSetting } from "@/server/services/settings";
import { waitFor } from "../helpers/collab";

const SECRET = "test-secret-test-secret-test-secret-1234";
const SEC = 32000; // 1 s of PCM16LE 16 kHz mono

let db: DB;
let owner: SessionUser;
let projectId: string;
let dir: string;
let clock: number;
let finished: string[];
let handle: MeetingAudioHandle | null;
let server: Server | null;
let url: string;
const sockets: WebSocket[] = [];
const unsubs: (() => void)[] = [];

interface Client {
  ws: WebSocket;
  msgs: Record<string, unknown>[];
  closed: Promise<{ code: number; reason: string }>;
  chunk(seq: number, fill?: number): void;
  waitMsg(pred: (m: Record<string, unknown>) => boolean, label?: string): Promise<Record<string, unknown>>;
}

function connect(meetingId: string, opts: { tokenFor?: string; param?: string; userId?: string } = {}): Promise<Client> {
  const token = signMeetingToken(SECRET, { meetingId: opts.tokenFor ?? meetingId, userId: opts.userId ?? owner.id }, clock);
  const q = new URLSearchParams({ token });
  if (opts.param) q.set("meetingId", opts.param);
  const ws = new WebSocket(`${url}?${q}`);
  ws.on("error", () => {});
  sockets.push(ws);
  const msgs: Record<string, unknown>[] = [];
  ws.on("message", (d, isBinary) => {
    if (!isBinary) msgs.push(JSON.parse(d.toString()));
  });
  const closed = new Promise<{ code: number; reason: string }>((r) =>
    ws.on("close", (code, reason) => r({ code, reason: reason.toString() })),
  );
  const c: Client = {
    ws,
    msgs,
    closed,
    chunk(seq, fill = 1) {
      const b = Buffer.alloc(4 + SEC, fill);
      b.writeUInt32BE(seq, 0);
      ws.send(b);
    },
    waitMsg: async (pred, label = "message") => (await waitFor(() => msgs.find(pred), 8000, label))!,
  };
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve(c));
    ws.once("unexpected-response", () => reject(new Error("unexpected response")));
  });
}

const ackOf = (seq: number) => (m: Record<string, unknown>) => m.type === "ack" && m.seq === seq;

async function start(over: Partial<MeetingAudioDeps> = {}) {
  handle = createMeetingAudioServer({
    db,
    stt: createFakeSttClient(),
    now: () => new Date(clock),
    secret: SECRET,
    onRecordingFinished: (id) => void finished.push(id),
    tickMs: 20,
    ...over,
  });
  server = createServer((_req, res) => res.end());
  server.on("upgrade", (req, socket, head) => handle!.handleUpgrade(req, socket, head));
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/meeting-audio`;
}

const newMeeting = async (title = "회의") =>
  (await createMeeting(db, owner, { projectId, title, source: "live", attendees: [{ name: "김철수" }] })).id;
const row = async (id: string) => (await db.select().from(meeting).where(eq(meeting.id, id)))[0];
const events = (id: string) => {
  const list: MeetingEvent[] = [];
  unsubs.push(subscribe(id, (e) => void list.push(e)));
  return list;
};

/** Wraps an STT client and counts the bytes forwarded to live sessions. */
function spyStt(inner: SttClient) {
  const sent: number[] = [];
  const stt: SttClient = {
    ...inner,
    async openLive(hw) {
      const live = await inner.openLive(hw);
      const wrapped: LiveStt = { ...live, send: (pcm) => (sent.push(pcm.length), live.send(pcm)) };
      return wrapped;
    },
  };
  return { stt, sent };
}

const limits = (o: Partial<NonNullable<MeetingAudioDeps["limitsOverride"]>> = {}) => ({
  limitSec: 3600,
  warnSec: 300,
  extendSec: 600,
  hardCapSec: 10800,
  lostDeviceSec: 1800,
  ...o,
});

beforeEach(async () => {
  db = await createTestDb();
  const u = await createUser(db, { username: `owner_${Math.random().toString(36).slice(2, 7)}` });
  owner = { id: u.id, username: u.username!, nickname: u.name, role: "user", mustChangePassword: false, theme: "white" };
  projectId = (await createProjectFor(db, owner.id, "P")).id;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "meet-"));
  process.env.MEETING_DIR = dir;
  clock = Date.UTC(2026, 10, 28, 3, 0, 0);
  finished = [];
  handle = null;
  server = null;
});

afterEach(async () => {
  for (const off of unsubs.splice(0)) off();
  for (const ws of sockets.splice(0)) ws.terminate();
  await handle?.destroy();
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  delete process.env.MEETING_DIR;
  await fs.rm(dir, { recursive: true, force: true });
});

describe("meeting audio socket", () => {
  it("acks every seq and stores audio", async () => {
    await start();
    const id = await newMeeting();
    const c = await connect(id);
    for (const s of [0, 1, 2]) c.chunk(s);
    for (const s of [0, 1, 2]) await c.waitMsg(ackOf(s), `ack ${s}`);
    const files = (await fs.readdir(path.join(meetingDir(id), "chunks"))).sort();
    expect(files).toEqual(["0.pcm", "1.pcm", "2.pcm"]);
    expect((await fs.stat(path.join(meetingDir(id), "chunks", "1.pcm"))).size).toBe(SEC);
    const m = await row(id);
    expect(m.status).toBe("recording");
    expect(m.startedAt?.getTime()).toBe(clock);
  });

  it("duplicate seq with the same bytes is acked but stored once", async () => {
    const spy = spyStt(createFakeSttClient());
    await start({ stt: spy.stt });
    const id = await newMeeting();
    const c = await connect(id);
    c.chunk(0, 1);
    await c.waitMsg(ackOf(0));
    c.chunk(0, 1); // the recorder's resend
    await waitFor(() => c.msgs.filter(ackOf(0)).length === 2, 8000, "second ack");
    expect(await fs.readdir(path.join(meetingDir(id), "chunks"))).toEqual(["0.pcm"]);
    expect(spy.sent).toEqual([SEC]); // forwarded to STT once
  });

  it("reused seq with different bytes (another device) gets drop conflict, never an ack", async () => {
    await start();
    const id = await newMeeting();
    const c = await connect(id);
    c.chunk(0, 1);
    await c.waitMsg(ackOf(0));
    c.chunk(0, 2);
    expect(await c.waitMsg((m) => m.type === "drop" && m.seq === 0)).toMatchObject({ reason: "conflict" });
    expect(c.msgs.filter(ackOf(0))).toHaveLength(1);
    const bytes = await fs.readFile(path.join(meetingDir(id), "chunks", "0.pcm"));
    expect(bytes[0]).toBe(1); // first copy kept
    // after finish too (late chunk path)
    c.ws.send("finish:0");
    await c.waitMsg((m) => m.type === "stop" && m.reason === "ended");
    c.chunk(0, 3);
    await waitFor(() => c.msgs.filter((m) => m.type === "drop" && m.seq === 0).length === 2, 8000, "second conflict");
    expect(c.msgs.filter(ackOf(0))).toHaveLength(1);
  });

  it("live finals are saved and published", async () => {
    await start();
    const id = await newMeeting();
    const ev = events(id);
    const c = await connect(id);
    c.chunk(0);
    c.chunk(1);
    const segs = await waitFor(async () => {
      const r = await db
        .select()
        .from(meetingSegment)
        .where(and(eq(meetingSegment.meetingId, id), eq(meetingSegment.kind, "live")))
        .orderBy(asc(meetingSegment.seq));
      return r.length === 2 ? r : null;
    }, 8000, "two live segments");
    if (!segs) throw new Error("unreachable");
    expect(segs.map((s) => s.text)).toEqual(["테스트 문장 1", "테스트 문장 2"]);
    expect(segs.map((s) => [s.seq, s.startMs, s.endMs])).toEqual([[0, 0, 1000], [1, 1000, 2000]]);
    await waitFor(() => ev.filter((e) => e.type === "final").length === 2, 8000, "final events");
    const f = ev.find((e) => e.type === "final");
    expect(f && f.type === "final" && f.segments[0].text).toBe("테스트 문장 1");
  });

  it("records with STT down and reports sttAvailable=false", async () => {
    await start({ stt: createFakeSttClient({ healthy: false }) });
    const id = await newMeeting();
    const ev = events(id);
    const c = await connect(id);
    c.chunk(0);
    await c.waitMsg(ackOf(0));
    await waitFor(async () => (await row(id)).sttLiveAvailable === false, 8000, "stt unavailable");
    expect((await row(id)).status).toBe("recording");
    await waitFor(() => ev.some((e) => e.type === "status" && e.sttLive === false), 8000, "status event");
    expect(await fs.readdir(path.join(meetingDir(id), "chunks"))).toEqual(["0.pcm"]);
  });

  it("live STT closing unexpectedly (1011) marks it unavailable and recording continues", async () => {
    const base = createFakeSttClient();
    const stt: SttClient = {
      ...base,
      async openLive(hw) {
        const live = await base.openLive(hw);
        let closeCb: ((e?: Error) => void) | null = null;
        let sent = 0;
        return {
          ...live,
          send(pcm) {
            live.send(pcm);
            if (++sent === 1) setImmediate(() => closeCb?.(new Error("live STT closed 1011 RuntimeError: boom")));
          },
          onClose(cb) {
            closeCb = cb;
            live.onClose(cb);
          },
        };
      },
    };
    await start({ stt });
    const id = await newMeeting();
    const ev = events(id);
    const c = await connect(id);
    c.chunk(0);
    await c.waitMsg(ackOf(0));
    await waitFor(async () => (await row(id)).sttLiveAvailable === false, 8000, "stt unavailable");
    await waitFor(() => ev.some((e) => e.type === "status" && e.sttLive === false), 8000, "status event");
    c.chunk(1);
    c.chunk(2);
    await c.waitMsg(ackOf(2));
    expect((await fs.readdir(path.join(meetingDir(id), "chunks"))).sort()).toEqual(["0.pcm", "1.pcm", "2.pcm"]);
    expect((await row(id)).status).toBe("recording");
  });

  it("out-of-range and empty frames get drop, never ack", async () => {
    await start({ limitsOverride: limits({ limitSec: 10, warnSec: 1, hardCapSec: 15 }) }); // bound 15 + 60 = 75
    const id = await newMeeting();
    const c = await connect(id);
    c.chunk(70); // ahead of the server clock but inside the bound: kept
    await c.waitMsg(ackOf(70));
    c.chunk(76);
    const empty = Buffer.alloc(4);
    empty.writeUInt32BE(1, 0);
    c.ws.send(empty);
    const big = Buffer.alloc(4 + 2 * SEC + 2, 1);
    big.writeUInt32BE(2, 0);
    c.ws.send(big);
    await c.waitMsg((m) => m.type === "drop" && m.seq === 76 && m.reason === "out_of_range", "drop out_of_range");
    await c.waitMsg((m) => m.type === "drop" && m.seq === 1 && m.reason === "empty", "drop empty");
    await c.waitMsg((m) => m.type === "drop" && m.seq === 2 && m.reason === "too_large", "drop too_large");
    expect(c.msgs.filter((m) => m.type === "ack").map((m) => m.seq)).toEqual([70]);
    c.ws.send("finish:9000000");
    await c.waitMsg((m) => m.type === "stop" && m.reason === "ended");
    await waitFor(() => finished.length === 1, 8000, "queued");
    expect(await fs.readdir(path.join(meetingDir(id), "chunks"))).toEqual(["70.pcm"]);
    const m = await row(id);
    expect(m.lastSeq).toBe(75);
    expect(m.durationMs).toBe(76_000);
    expect(m.hasGaps).toBe(true);
  });

  it("extended meeting keeps its seq bound after the hard cap is lowered and the server restarts (I-3)", async () => {
    const id = await newMeeting();
    // extended to 200 s while the cap was higher; then the admin lowered the cap to 15 s and the server restarted
    await db.update(meeting)
      .set({ status: "recording", startedAt: new Date(clock - 100_000), limitSec: 200 })
      .where(eq(meeting.id, id));
    await start({ limitsOverride: limits({ limitSec: 10, warnSec: 1, hardCapSec: 15 }) }); // bound max(15, 200) + 60 = 260
    const c = await connect(id);
    c.chunk(150);
    await c.waitMsg(ackOf(150), "late chunk inside the extended limit");
    c.chunk(261);
    await c.waitMsg((m) => m.type === "drop" && m.seq === 261 && m.reason === "out_of_range", "drop past the bound");
    expect(c.msgs.filter((m) => m.type === "ack").map((m) => m.seq)).toEqual([150]);
  });

  it("offline device recording to its limit is not finished early and all chunks end up in audio.wav", async () => {
    await start({ limitsOverride: limits({ limitSec: 10, warnSec: 1, lostDeviceSec: 5 }) });
    const id = await newMeeting();
    const a = await connect(id);
    a.chunk(0, 10);
    a.chunk(1, 11);
    await a.waitMsg(ackOf(1));
    clock += 1000;
    a.ws.close();
    await a.closed;
    await new Promise((r) => setTimeout(r, 100));
    clock += 11_000; // 12 s: past disconnect + 5 s, but not past limit (10 s) + 5 s
    await new Promise((r) => setTimeout(r, 150));
    expect((await row(id)).status).toBe("recording");
    expect(finished).toEqual([]);

    const b = await connect(id);
    for (let seq = 2; seq <= 9; seq++) b.chunk(seq, 10 + seq);
    await b.waitMsg(ackOf(9));
    expect(b.msgs.some((m) => m.type === "drop")).toBe(false);
    b.ws.send("finish:9");
    await b.waitMsg((m) => m.type === "stop" && m.reason === "ended");
    await waitFor(() => finished.length === 1, 8000, "queued");
    const m = await row(id);
    expect(m.status).toBe("queued");
    expect(m.hasGaps).toBe(false);
    expect(m.durationMs).toBe(10_000);
    const wav = await fs.readFile(path.join(meetingDir(id), "audio.wav"));
    expect(wav.length).toBe(44 + 10 * SEC);
    for (let seq = 0; seq <= 9; seq++) expect(wav[44 + seq * SEC]).toBe(10 + seq);
  });

  it("tail after lost-device finish raises lastSeq and requeues", async () => {
    await start({ limitsOverride: limits({ limitSec: 3, warnSec: 1, lostDeviceSec: 5 }) });
    const id = await newMeeting();
    const a = await connect(id);
    a.chunk(0);
    a.chunk(1);
    await a.waitMsg(ackOf(1));
    a.ws.close();
    await a.closed;
    await new Promise((r) => setTimeout(r, 100));
    clock += 9000;
    await waitFor(async () => (await row(id)).status === "queued", 8000, "lost device finish");
    expect((await row(id)).lastSeq).toBe(1);
    expect((await row(id)).hasGaps).toBe(true);
    expect(finished).toEqual([id]);

    const b = await connect(id);
    await b.waitMsg((m) => m.type === "stop" && m.reason === "ended");
    b.chunk(2);
    b.chunk(3);
    await b.waitMsg(ackOf(3));
    expect(b.msgs.some((m) => m.type === "drop")).toBe(false);
    b.ws.send("finish:3");
    await waitFor(() => finished.length === 2, 8000, "requeued");
    const m = await row(id);
    expect(m.lastSeq).toBe(3);
    expect(m.hasGaps).toBe(false);
    expect(m.durationMs).toBe(4000);
    expect(m.status).toBe("queued");
  });

  it("failed re-assembly is retried and then requeues", async () => {
    let calls = 0;
    await start({
      assemble: async (id, last) => {
        if (++calls === 1) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
        return assembleWav(id, last);
      },
    });
    const id = await newMeeting();
    const c = await connect(id);
    c.chunk(0);
    await c.waitMsg(ackOf(0));
    c.ws.send("finish:0");
    await c.waitMsg((m) => m.type === "stop" && m.reason === "ended");
    await waitFor(() => calls === 1, 8000, "first assembly");
    await new Promise((r) => setTimeout(r, 100));
    expect(finished).toEqual([]);
    expect((await row(id)).status).not.toBe("queued");
    clock += 5000; // first retry backoff
    await waitFor(() => finished.length === 1, 8000, "retried");
    expect(calls).toBe(2);
    const m = await row(id);
    expect(m.status).toBe("queued");
    expect(m.durationMs).toBe(1000);
  });

  it("repeated assembly failure marks failed, frees the slot, and a later success requeues", async () => {
    let calls = 0;
    await start({
      assemble: async (id, last) => {
        if (++calls <= 3) throw new Error("ENOSPC: no space left on device");
        return assembleWav(id, last);
      },
    });
    const id = await newMeeting("a");
    const ev = events(id);
    const c = await connect(id);
    c.chunk(0);
    await c.waitMsg(ackOf(0));
    c.ws.send("finish:0");
    await c.waitMsg((m) => m.type === "stop" && m.reason === "ended");
    await waitFor(async () => (await row(id)).error === ASSEMBLY_RETRY_ERROR, 8000, "error written");
    expect((await row(id)).status).toBe("recording");
    await waitFor(() => ev.some((e) => e.type === "status" && e.error === ASSEMBLY_RETRY_ERROR), 8000, "error event");
    clock += 5000;
    await waitFor(() => calls === 2, 8000, "second attempt");
    expect((await row(id)).status).toBe("recording");
    clock += 10_000;
    await waitFor(async () => (await row(id)).status === "failed", 8000, "failed after 3");
    expect(calls).toBe(3);
    expect((await row(id)).error).toBe(ASSEMBLY_RETRY_ERROR);
    await waitFor(() => ev.some((e) => e.type === "status" && e.status === "failed"), 8000, "failed event");

    // the slot is free: three more live meetings can start (maxConcurrent 3)
    for (const t of ["b", "c", "d"]) {
      const o = await connect(await newMeeting(t));
      o.chunk(0);
      await o.waitMsg(ackOf(0));
    }

    clock += 20_000;
    await waitFor(() => finished.length === 1, 8000, "requeued after success");
    expect(calls).toBe(4);
    const m = await row(id);
    expect(m.status).toBe("queued");
    expect(m.error).toBeNull();
    expect(m.durationMs).toBe(1000);
  });

  it("db update failure after assemble is retried", async () => {
    let failQueued = 1;
    const flaky = new Proxy(db, {
      get(t, k) {
        const v = Reflect.get(t, k);
        if (k !== "update") return typeof v === "function" ? v.bind(t) : v;
        return (tbl: Parameters<DB["update"]>[0]) => {
          const b = t.update(tbl);
          return new Proxy(b, {
            get(bt, bk) {
              const bv = Reflect.get(bt, bk);
              if (bk === "set") {
                return (vals: Record<string, unknown>) => {
                  if (vals.status === "queued" && failQueued-- > 0) throw new Error("connection terminated");
                  return (bv as (x: unknown) => unknown).call(bt, vals);
                };
              }
              return typeof bv === "function" ? bv.bind(bt) : bv;
            },
          });
        };
      },
    }) as DB;
    await start({ db: flaky });
    const id = await newMeeting();
    const c = await connect(id);
    c.chunk(0);
    await c.waitMsg(ackOf(0));
    c.ws.send("finish:0");
    await c.waitMsg((m) => m.type === "stop" && m.reason === "ended");
    await waitFor(async () => (await row(id)).error === ASSEMBLY_RETRY_ERROR, 8000, "first attempt failed");
    expect(finished).toEqual([]);
    clock += 5000;
    await waitFor(() => finished.length === 1, 8000, "retried");
    const m = await row(id);
    expect(m.status).toBe("queued");
    expect(m.error).toBeNull();
  });

  it("late assembly failure on a done/queued meeting leaves its status alone", async () => {
    let calls = 0;
    await start({
      assemble: async (id, last) => {
        if (++calls >= 2) throw new Error("EPERM: operation not permitted, rename");
        return assembleWav(id, last);
      },
    });
    const id = await newMeeting();
    const a = await connect(id);
    a.chunk(0);
    a.chunk(2);
    await a.waitMsg(ackOf(2));
    a.ws.send("finish:2");
    await waitFor(() => finished.length === 1, 8000, "first assembly");
    a.ws.close();
    await a.closed;

    for (const status of ["done", "queued"] as const) {
      await db.update(meeting).set({ status, error: null }).where(eq(meeting.id, id));
      const before = calls;
      const b = await connect(id);
      await b.waitMsg((m) => m.type === "stop" && m.reason === "ended");
      b.chunk(1 + (status === "queued" ? 2 : 0)); // seq 1, then a tail seq 3
      await b.waitMsg((m) => m.type === "ack");
      b.ws.send(status === "queued" ? "finish:3" : "finish:2");
      // fail through the "failed after 3" threshold: the row must not change
      await waitFor(() => calls === before + 1, 8000, `${status}: attempt 1`);
      for (const [k, step] of [[2, 5_000], [3, 10_000], [4, 20_000]] as const) {
        clock += step * (status === "queued" ? 16 : 1); // the backoff keeps doubling across both rounds
        await waitFor(() => calls >= before + k, 8000, `${status}: attempt ${k}`);
      }
      await new Promise((r) => setTimeout(r, 50));
      const m = await row(id);
      expect(m.status).toBe(status);
      expect(m.error).toBeNull();
      expect(finished).toEqual([id]);
      b.ws.close();
      await b.closed;
    }
  });

  it("pipeline-failed meeting rejects audio token and socket", async () => {
    await start();
    const id = await newMeeting();
    await db.update(meeting).set({ status: "failed", error: "받아쓰기에 실패했어요" }).where(eq(meeting.id, id));
    await expect(issueAudioToken(db, SECRET, owner, id, clock)).rejects.toMatchObject({ code: "VALIDATION" });
    const c = await connect(id);
    expect((await c.closed).code).toBe(4409);

    // failed by audio assembly: still takes late chunks
    await db.update(meeting).set({ error: ASSEMBLY_RETRY_ERROR, lastSeq: 0 }).where(eq(meeting.id, id));
    const t = await issueAudioToken(db, SECRET, owner, id, clock);
    expect(t.token).toBeTruthy();
    const d = await connect(id);
    await d.waitMsg((m) => m.type === "stop" && m.reason === "ended");
    d.chunk(0);
    await d.waitMsg(ackOf(0));
  });

  it("monthly minutes limit closes with 4429 MONTHLY_LIMIT", async () => {
    await setSetting(db, "meeting.monthlyMinutesPerUser", 1);
    const used = await newMeeting("earlier");
    await db.update(meeting).set({ status: "done", durationMs: 60_000, createdAt: new Date(clock) }).where(eq(meeting.id, used));
    await start();
    const c = await connect(await newMeeting());
    expect(await c.closed).toEqual({ code: 4429, reason: "MONTHLY_LIMIT" });
  });

  it("monthly limit 0 means unlimited (R14): 10,000 minutes used still starts recording", async () => {
    await setSetting(db, "meeting.monthlyMinutesPerUser", 0);
    const used = await newMeeting("earlier");
    await db.update(meeting).set({ status: "done", durationMs: 10_000 * 60_000, createdAt: new Date(clock) }).where(eq(meeting.id, used));
    await start();
    const c = await connect(await newMeeting());
    const h = await c.waitMsg((m) => m.type === "hello");
    expect(h).toMatchObject({ type: "hello", mode: "recording" });
  });

  it("hello and the audio token tell the recorder the next seq; ended carries lastSeq and missing", async () => {
    await start();
    const id = await newMeeting();
    expect((await issueAudioToken(db, SECRET, owner, id, clock)).nextSeq).toBe(0);
    const a = await connect(id);
    const h0 = await a.waitMsg((m) => m.type === "hello");
    expect(h0).toMatchObject({ nextSeq: 0, mode: "recording", lastSeq: null, remainingSec: 3600 });
    expect(a.msgs[0].type).toBe("hello");
    a.chunk(0);
    a.chunk(2);
    await a.waitMsg(ackOf(2));
    a.ws.close();
    await a.closed;

    // a recorder that restarted would reuse seq 0; it is told to continue at 3
    expect((await issueAudioToken(db, SECRET, owner, id, clock)).nextSeq).toBe(3);
    const b = await connect(id);
    expect(await b.waitMsg((m) => m.type === "hello")).toMatchObject({ nextSeq: 3, mode: "recording", lastSeq: null });
    b.ws.send("finish:2");
    expect(await b.waitMsg((m) => m.type === "stop" && m.reason === "ended")).toMatchObject({ lastSeq: 2, missing: [1] });
    b.ws.close();
    await b.closed;

    const c = await connect(id);
    expect(await c.waitMsg((m) => m.type === "hello")).toMatchObject({
      nextSeq: 3, mode: "finished", lastSeq: 2, remainingSec: null,
    });
    expect(await c.waitMsg((m) => m.type === "stop" && m.reason === "ended")).toMatchObject({ lastSeq: 2, missing: [1] });
  });

  it("a busy chunk file (EBUSY) fails the assembly and is retried instead of becoming a gap", async () => {
    const real = fs.readFile;
    let busy = 0;
    const spy = vi.spyOn(fs, "readFile").mockImplementation((async (p: Parameters<typeof fs.readFile>[0], o?: never) => {
      if (String(p).endsWith(`${path.sep}1.pcm`) && busy-- > 0) {
        throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      }
      return real(p, o);
    }) as typeof fs.readFile);
    try {
      await start();
      const id = await newMeeting();
      const c = await connect(id);
      for (const q of [0, 1, 2]) c.chunk(q);
      await c.waitMsg(ackOf(2));
      busy = 1; // armed after storing (storeChunk reads an existing chunk to compare)
      c.ws.send("finish:2");
      await waitFor(async () => (await row(id)).error === ASSEMBLY_RETRY_ERROR, 8000, "first attempt failed");
      expect(finished).toEqual([]);
      clock += 5000;
      await waitFor(() => finished.length === 1, 8000, "retried");
      const m = await row(id);
      expect(m.hasGaps).toBe(false);
      expect(m.durationMs).toBe(3000);
    } finally {
      spy.mockRestore();
    }
  });

  it("a busy chunk folder (EBUSY) while sending ended does not skip the assembly", async () => {
    const real = fs.readdir;
    let busy = 0;
    const spy = vi.spyOn(fs, "readdir").mockImplementation((async (p: string, o?: never) => {
      if (String(p).endsWith(`${path.sep}chunks`) && busy > 0) {
        busy -= 1;
        throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      }
      return real(p, o);
    }) as unknown as typeof fs.readdir);
    try {
      await start();
      const id = await newMeeting();
      const c = await connect(id);
      for (const q of [0, 1]) c.chunk(q);
      await c.waitMsg(ackOf(1));
      busy = 1; // the first chunk-folder read after finish is sendEnded's
      c.ws.send("finish:1");
      await waitFor(() => finished.length === 1, 8000, "queued despite the busy folder");
      const m = await row(id);
      expect(m.status).toBe("queued");
      expect(m.durationMs).toBe(2000);
      // the client was not told ended; its next finish gets it
      c.ws.send("finish:1");
      expect(await c.waitMsg((x) => x.type === "stop" && x.reason === "ended")).toMatchObject({ lastSeq: 1, missing: [] });
    } finally {
      spy.mockRestore();
    }
  });

  it("too many queued frames close the socket with 1013", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    await start({ assemble: async (id, last) => (await gate, assembleWav(id, last)) });
    const id = await newMeeting();
    const c = await connect(id);
    c.chunk(0);
    await c.waitMsg(ackOf(0));
    c.ws.send("finish:0"); // assembly blocks the meeting queue
    await c.waitMsg((m) => m.type === "stop" && m.reason === "ended");
    for (let q = 1; q <= 130; q++) c.chunk(q);
    expect(await c.closed).toEqual({ code: 1013, reason: "TRY_AGAIN_LATER" });
    release();
    await waitFor(() => finished.length === 1, 8000, "queued after release");
  });

  it("stops at the limit and queues the final pass", async () => {
    await start({ limitsOverride: limits({ limitSec: 3, warnSec: 1 }) });
    const id = await newMeeting();
    const ev = events(id);
    const c = await connect(id);
    c.chunk(0);
    await c.waitMsg(ackOf(0));
    clock += 1000;
    c.chunk(1);
    await c.waitMsg(ackOf(1));
    expect(c.msgs.some((m) => m.type === "limit")).toBe(false);
    clock += 1000;
    c.chunk(2);
    await c.waitMsg((m) => m.type === "limit", "limit warning");
    await waitFor(() => ev.some((e) => e.type === "warn"), 8000, "warn event");
    expect(c.msgs.some((m) => m.type === "stop")).toBe(false);
    clock += 1000;
    c.chunk(3);
    await c.waitMsg((m) => m.type === "stop" && m.reason === "limit", "stop limit");
    await c.waitMsg(ackOf(3));
    c.ws.send("finish:3");
    await c.waitMsg((m) => m.type === "stop" && m.reason === "ended", "stop ended");
    const m = await row(id);
    expect(m.status).toBe("queued");
    expect(m.durationMs).toBe(4000);
    expect(m.endedAt?.getTime()).toBe(clock);
    expect(m.hasGaps).toBe(false);
    expect(m.lastSeq).toBe(3);
    expect(finished).toEqual([id]);
    expect((await fs.stat(path.join(meetingDir(id), "audio.wav"))).size).toBe(44 + 4 * SEC);
  });

  it("socket drop does not finish; finish:<lastSeq> after reconnect does", async () => {
    await start();
    const id = await newMeeting();
    const ev = events(id);
    const a = await connect(id);
    a.chunk(0);
    a.chunk(1);
    await a.waitMsg(ackOf(1));
    a.ws.close();
    await waitFor(() => ev.some((e) => e.type === "status" && e.deviceConnected === false), 8000, "disconnected");
    clock += 60_000;
    await new Promise((r) => setTimeout(r, 100));
    expect((await row(id)).status).toBe("recording");
    expect(finished).toEqual([]);

    const b = await connect(id);
    b.chunk(2);
    await b.waitMsg(ackOf(2));
    b.ws.send("finish:2");
    await b.waitMsg((m) => m.type === "stop" && m.reason === "ended", "stop ended");
    const m = await row(id);
    expect(m.status).toBe("queued");
    expect(m.hasGaps).toBe(false);
    expect(m.durationMs).toBe(3000);
    expect(finished).toEqual([id]);
  });

  it("chunks arriving after finish are added, re-assembled and requeued", async () => {
    await start();
    const id = await newMeeting();
    const a = await connect(id);
    a.chunk(0);
    a.chunk(2); // seq 1 still in the browser
    await a.waitMsg(ackOf(2));
    a.ws.send("finish:2");
    await a.waitMsg((m) => m.type === "stop" && m.reason === "ended");
    expect((await row(id)).hasGaps).toBe(true);
    expect(finished).toEqual([id]);
    a.ws.close();

    const b = await connect(id);
    await b.waitMsg((m) => m.type === "stop" && m.reason === "ended", "told the meeting ended");
    b.chunk(1);
    b.chunk(3); // tail beyond lastSeq: kept, raises lastSeq
    await b.waitMsg(ackOf(1));
    await b.waitMsg(ackOf(3));
    b.ws.send("finish:3");
    await waitFor(() => finished.length === 2, 8000, "requeued");
    const m = await row(id);
    expect(m.hasGaps).toBe(false);
    expect(m.status).toBe("queued");
    expect(m.lastSeq).toBe(3);
    expect(m.durationMs).toBe(4000);
    expect((await fs.readdir(path.join(meetingDir(id), "chunks"))).sort()).toEqual(["0.pcm", "1.pcm", "2.pcm", "3.pcm"]);
  });

  it("late re-assembly never rewrites a running job's status; it asks for a rerun (and requeues a done one)", async () => {
    await start();
    const id = await newMeeting();
    const a = await connect(id);
    a.chunk(0);
    a.chunk(2);
    await a.waitMsg(ackOf(2));
    a.ws.send("finish:2");
    await waitFor(() => finished.length === 1, 8000, "queued");
    a.ws.close();
    await a.closed;

    await db.update(meeting).set({ status: "transcribing", progress: 40 }).where(eq(meeting.id, id));
    const b = await connect(id);
    await b.waitMsg((m) => m.type === "stop" && m.reason === "ended");
    b.chunk(1);
    await b.waitMsg(ackOf(1));
    b.ws.send("finish:2");
    await waitFor(() => finished.length === 2, 8000, "rerun asked");
    let m = await row(id);
    expect(m.status).toBe("transcribing");
    expect(m.progress).toBe(40);
    expect(m.hasGaps).toBe(false);
    b.ws.close();
    await b.closed;

    await db.update(meeting).set({ status: "done", progress: 100 }).where(eq(meeting.id, id));
    const c = await connect(id);
    await c.waitMsg((m) => m.type === "stop" && m.reason === "ended");
    c.chunk(3);
    await c.waitMsg(ackOf(3));
    c.ws.send("finish:3");
    await waitFor(() => finished.length === 3, 8000, "done requeued");
    m = await row(id);
    expect(m.status).toBe("queued");
    expect(m.lastSeq).toBe(3);
  });

  it("a late tail chunk raising lastSeq is stored in the DB before its ack (I-2)", async () => {
    await start();
    const id = await newMeeting();
    const a = await connect(id);
    a.chunk(0);
    a.chunk(1);
    await a.waitMsg(ackOf(1));
    a.ws.send("finish:1");
    await waitFor(() => finished.length === 1, 8000, "queued");
    a.ws.close();
    await a.closed;
    const b = await connect(id);
    await b.waitMsg((m) => m.type === "stop" && m.reason === "ended");
    b.chunk(3);
    await b.waitMsg(ackOf(3));
    expect((await row(id)).lastSeq).toBe(3); // no finish / close yet
  });

  it("connecting to an ended recording row (recovery not done yet) re-assembles it, never resumes it", async () => {
    const id = await newMeeting();
    await storeChunk(id, 0, Buffer.alloc(SEC, 1));
    await storeChunk(id, 1, Buffer.alloc(SEC, 2));
    await db.update(meeting)
      .set({ status: "recording", startedAt: new Date(clock - 60_000), endedAt: new Date(clock), lastSeq: 1 })
      .where(eq(meeting.id, id));
    let left = 1; // recovery's first query fails and is retried only much later
    const flaky = new Proxy(db, {
      get(t, p) {
        const v = Reflect.get(t, p) as unknown;
        if (p === "select" && left > 0) {
          left -= 1;
          return () => {
            throw new Error("connect ECONNREFUSED");
          };
        }
        return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(t) : v;
      },
    }) as DB;
    await start({ db: flaky, dbRetryMs: 600_000 });
    const c = await connect(id);
    await c.waitMsg((m) => m.type === "hello");
    expect(c.msgs.find((m) => m.type === "hello")?.mode).toBe("finished");
    await waitFor(() => finished.length === 1, 8000, "queued");
    expect((await row(id)).status).toBe("queued");
  });

  it("lost device finishes after lostDeviceSec with hasGaps", async () => {
    await start({ limitsOverride: limits({ limitSec: 3, warnSec: 1, lostDeviceSec: 5 }) });
    const id = await newMeeting();
    const a = await connect(id);
    a.chunk(0);
    a.chunk(1);
    await a.waitMsg(ackOf(1));
    a.ws.close();
    await a.closed;
    await new Promise((r) => setTimeout(r, 100));
    clock += 7000; // limit (3 s) + lostDeviceSec (5 s) not yet over
    await new Promise((r) => setTimeout(r, 100));
    expect((await row(id)).status).toBe("recording");
    clock += 2000;
    await waitFor(async () => (await row(id)).status === "queued", 8000, "lost device finish");
    const m = await row(id);
    expect(m.hasGaps).toBe(true);
    expect(m.lastSeq).toBe(1);
    expect(m.durationMs).toBe(2000);
    expect(finished).toEqual([id]);
  });

  it("extend raises limit but not past hard cap", async () => {
    await start({ limitsOverride: limits({ limitSec: 3, warnSec: 1, extendSec: 10, hardCapSec: 15 }) });
    const id = await newMeeting();
    const c = await connect(id);
    c.chunk(0);
    await c.waitMsg(ackOf(0));
    expect((await row(id)).limitSec).toBe(3);
    await expect(handle!.extend(owner, id)).resolves.toEqual({ limitSec: 13 });
    await expect(handle!.extend(owner, id)).resolves.toEqual({ limitSec: 15 });
    await expect(handle!.extend(owner, id)).rejects.toMatchObject({ code: "MEETING_LIMIT" });
    expect((await row(id)).limitSec).toBe(15);
    clock += 3000;
    c.chunk(1);
    await c.waitMsg(ackOf(1));
    expect(c.msgs.some((m) => m.type === "stop")).toBe(false);
  });

  it("fourth concurrent meeting is refused with 4429", async () => {
    await start();
    const ids = [await newMeeting("a"), await newMeeting("b"), await newMeeting("c"), await newMeeting("d")];
    for (const id of ids.slice(0, 3)) {
      const c = await connect(id);
      c.chunk(0);
      await c.waitMsg(ackOf(0));
    }
    const fourth = await connect(ids[3]);
    expect(await fourth.closed).toEqual({ code: 4429, reason: "CONCURRENCY" });
    expect((await row(ids[3])).status).toBe("ready");
  });

  it("the creator's meeting bundle off: a ready meeting does not start, a recording under way goes on", async () => {
    await start();
    const ready = await newMeeting("ready");
    const rec = await newMeeting("rec");
    const a = await connect(rec);
    a.chunk(0);
    await a.waitMsg(ackOf(0));
    a.ws.close();
    await grantFeatures(db, owner.id, { meeting: false });
    const refused = await connect(ready);
    expect(await refused.closed).toEqual({ code: 4403, reason: "FEATURE_OFF" });
    expect((await row(ready)).status).toBe("ready");
    // reconnecting to the recording keeps it going (audio is never cut off by the switch)
    const b = await connect(rec);
    b.chunk(1);
    await b.waitMsg(ackOf(1));
    expect((await row(rec)).status).toBe("recording");
  });

  it("socket rejects token for another meeting", async () => {
    await start();
    const a = await newMeeting("a");
    const b = await newMeeting("b");
    const c = await connect(b, { tokenFor: a, param: b });
    expect((await c.closed).code).toBe(4401);
    const bad = new WebSocket(`${url}?token=garbage`);
    bad.on("error", () => {});
    sockets.push(bad);
    const code = await new Promise<number>((r) => bad.on("close", (c2) => r(c2)));
    expect(code).toBe(4401);
    expect((await row(b)).status).toBe("ready");
  });
});

describe("meeting files", () => {
  it("a valid token for a user who is not a project member closes with 4404 (M-3)", async () => {
    await start();
    const id = await newMeeting();
    const stranger = await createUser(db, { username: `stranger_${Math.random().toString(36).slice(2, 7)}` });
    const c = await connect(id, { userId: stranger.id });
    expect(await c.closed).toEqual({ code: 4404, reason: "NOT_FOUND" });
    expect((await row(id)).status).toBe("ready");
  });

  it("assembleWav removes .tmp leftovers", async () => {
    const id = "m_test_tmp";
    await storeChunk(id, 0, Buffer.alloc(SEC, 1));
    await fs.writeFile(path.join(meetingDir(id), "chunks", "1.pcm.dead.tmp"), "x");
    await fs.writeFile(path.join(meetingDir(id), "audio.wav.dead.tmp"), "x");
    await assembleWav(id, 0);
    expect(await fs.readdir(path.join(meetingDir(id), "chunks"))).toEqual(["0.pcm"]);
    expect((await fs.readdir(meetingDir(id))).sort()).toEqual(["audio.wav", "chunks"]);
  });

  it("assembleWav fills a missing seq with silence", async () => {
    const id = "m_test_1";
    expect(await storeChunk(id, 0, Buffer.alloc(SEC, 1))).toBe("stored");
    expect(await storeChunk(id, 0, Buffer.alloc(SEC, 1))).toBe("same");
    expect(await storeChunk(id, 0, Buffer.alloc(SEC, 9))).toBe("conflict");
    expect(await storeChunk(id, 2, Buffer.alloc(SEC, 3))).toBe("stored");
    const r = await assembleWav(id, 2);
    expect(r.missing).toEqual([1]);
    expect(r.durationMs).toBe(3000);
    expect(r.path).toBe(path.join(meetingDir(id), "audio.wav"));
    const wav = await fs.readFile(r.path);
    expect(wav.length).toBe(44 + 3 * SEC);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav[44]).toBe(1);
    expect(wav.subarray(44 + SEC, 44 + 2 * SEC).every((x) => x === 0)).toBe(true);
    expect(wav[44 + 2 * SEC]).toBe(3);
  });
});
