import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openChunkQueue, type ChunkQueue } from "@/lib/meetings/chunk-queue";
import {
  CHUNK_BYTES, DROP_ERROR, OTHER_TAB_ERROR, QUEUE_ERROR, STALL_NOTICE, STORE_NOTICE, TokenError, createRecorder, type Recorder, type RecorderDeps, type SocketLike, type TokenInfo,
} from "@/lib/meetings/recorder";

// ── fakes ──────────────────────────────────────────────────────────────────────────────────

class FakeSocket implements SocketLike {
  readyState = 0;
  binaryType = "blob";
  sent: (ArrayBuffer | string)[] = [];
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  closedBy: number | null = null;
  constructor(readonly token: string) {}
  send(d: ArrayBuffer | string) {
    if (this.readyState !== 1) throw new Error("not open");
    this.sent.push(d);
  }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.closedBy = code;
    this.readyState = 3;
    queueMicrotask(() => this.onclose?.({ code, reason }));
  }
  /** server side */
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  msg(o: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(o) });
  }
  hello(nextSeq = 0, o: Record<string, unknown> = {}) {
    this.open();
    this.msg({ type: "hello", nextSeq, mode: "recording", lastSeq: null, remainingSec: 3600, ...o });
  }
  drop(code: number, reason = "") {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  frames(): number[] {
    return this.sent.filter((d): d is ArrayBuffer => typeof d !== "string").map((b) => new DataView(b).getUint32(0));
  }
  texts(): string[] {
    return this.sent.filter((d): d is string => typeof d === "string");
  }
  ackAll() {
    for (const s of this.frames()) this.msg({ type: "ack", seq: s });
  }
}

function fakeClock() {
  let t = 1_000_000;
  let id = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => t,
    setTimeout: (fn: () => void, ms: number) => {
      timers.set(++id, { at: t + ms, fn });
      return id;
    },
    clearTimeout: (h: unknown) => void timers.delete(h as number),
    /** Runs due timers in order, letting promises (IndexedDB) settle between them. */
    async advance(ms: number) {
      const end = t + ms;
      for (;;) {
        await settle();
        let next: [number, { at: number; fn: () => void }] | null = null;
        for (const e of timers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
        if (!next) break;
        timers.delete(next[0]);
        t = next[1].at;
        next[1].fn();
      }
      t = end;
      await settle();
    },
  };
}

const settle = async () => {
  for (let i = 0; i < 30; i++) await new Promise<void>((r) => setImmediate(r));
};

async function until<T>(fn: () => T | Promise<T>, label: string, ms = 3000): Promise<NonNullable<Awaited<T>>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<Awaited<T>>;
    if (Date.now() > end) throw new Error(`timed out: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

interface Harness {
  rec: Recorder;
  queue: ChunkQueue;
  clock: ReturnType<typeof fakeClock>;
  sockets: FakeSocket[];
  tokens: number;
  /** token requests, failed ones included */
  tokenCalls: number;
  online: boolean;
  captureStarts: number;
  captureStops: number;
  resumes: number;
  persists: number;
  /** with slowStop: lets capture.stop() deliver its tail chunk and resolve */
  releaseStop(): void;
  /** pushes one second of audio from the "microphone" */
  chunk(fill?: number): void;
  last(): FakeSocket;
}

const token = (o: Partial<TokenInfo> = {}): TokenInfo => ({
  token: "t", limitSec: 3600, warnSec: 300, startedAt: null, nextSeq: 0, ...o,
});

async function harness(
  o: {
    token?: Partial<TokenInfo>;
    queue?: ChunkQueue | Promise<ChunkQueue>;
    tokenError?: () => Error | null;
    wakeLock?: RecorderDeps["wakeLock"];
    lock?: RecorderDeps["lock"];
    slowStop?: boolean;
    /** the microphone is refused while this returns true */
    micDenied?: () => boolean;
  } = {},
): Promise<Harness> {
  const queueDep = o.queue ?? (await openChunkQueue());
  if (queueDep instanceof Promise) queueDep.catch(() => {});
  const queue = queueDep as ChunkQueue;
  let stopGate: () => void = () => {};
  const gate = new Promise<void>((r) => (stopGate = r));
  const clock = fakeClock();
  let onChunk: ((pcm: ArrayBuffer) => void) | null = null;
  const h = {
    queue,
    clock,
    sockets: [] as FakeSocket[],
    tokens: 0,
    tokenCalls: 0,
    online: true,
    captureStarts: 0,
    captureStops: 0,
    resumes: 0,
    persists: 0,
    releaseStop: () => stopGate(),
    chunk(fill = 1) {
      onChunk?.(new Uint8Array(CHUNK_BYTES).fill(fill).buffer);
    },
    last() {
      return h.sockets[h.sockets.length - 1];
    },
  } as Harness;
  const deps: RecorderDeps = {
    meetingId: "m1",
    queue: queueDep,
    fetchToken: async () => {
      h.tokenCalls += 1;
      if (!h.online) throw new TypeError("Failed to fetch");
      const err = o.tokenError?.();
      if (err) throw err;
      h.tokens += 1;
      return token({ token: `tok${h.tokens}`, ...o.token });
    },
    connect: (tok) => {
      const s = new FakeSocket(tok);
      h.sockets.push(s);
      return s;
    },
    startCapture: async (cb) => {
      if (o.micDenied?.()) throw new DOMException("denied", "NotAllowedError");
      h.captureStarts += 1;
      onChunk = cb;
      const cbNow = cb;
      return {
        stop: async () => {
          h.captureStops += 1;
          onChunk = null;
          if (o.slowStop) {
            await gate;
            cbNow(new Uint8Array(1000).fill(9).buffer); // the flushed partial last second
          }
        },
        resume: async () => void (h.resumes += 1),
      };
    },
    wakeLock: o.wakeLock,
    lock: o.lock,
    persist: () => void (h.persists += 1),
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  };
  h.rec = createRecorder(deps);
  return h;
}

/** start() + first socket + hello, resolves once capture is running. */
async function started(h: Harness, nextSeq = 0, hello: Record<string, unknown> = {}) {
  const p = h.rec.start();
  const s = await until(() => h.sockets[0], "first socket");
  s.hello(nextSeq, hello);
  await p;
  return s;
}

let rec: Recorder | null = null;

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

afterEach(() => {
  rec?.dispose();
  rec = null;
});

// ── tests ──────────────────────────────────────────────────────────────────────────────────

describe("meeting recorder", () => {
  it("each chunk is queued, then sent as 4-byte seq + 32 000 bytes and deleted on its ack", async () => {
    const h = await harness();
    rec = h.rec;
    const s = await started(h);
    h.chunk(7);
    await until(() => s.frames().length === 1, "frame sent");
    const f = s.sent.find((d) => typeof d !== "string") as ArrayBuffer;
    expect(f.byteLength).toBe(4 + CHUNK_BYTES);
    expect(new Uint8Array(f)[4]).toBe(7);
    expect((await h.queue.pending("m1")).map((c) => c.seq)).toEqual([0]);
    expect(h.rec.getSnapshot()).toMatchObject({ state: "recording", pendingChunks: 1 });
    s.msg({ type: "ack", seq: 0 });
    await until(async () => (await h.queue.pending("m1")).length === 0, "acked chunk deleted");
    await until(() => h.rec.getSnapshot().pendingChunks === 0, "pending count");
  });

  it("first seq is max(local+1, hello.nextSeq)", async () => {
    const q = await openChunkQueue();
    for (const seq of [2, 4]) await q.put("m1", seq, new Uint8Array(CHUNK_BYTES).buffer);
    const h = await harness({ queue: q });
    rec = h.rec;
    const s = await started(h, 9);
    await until(() => s.frames().length === 2, "old chunks resent");
    h.chunk();
    await until(() => s.frames().length === 3, "new chunk");
    expect(s.frames()).toEqual([2, 4, 9]);
  });

  it("first seq continues after local chunks when the server knows fewer", async () => {
    const q = await openChunkQueue();
    await q.put("m1", 4, new Uint8Array(CHUNK_BYTES).buffer);
    const h = await harness({ queue: q });
    rec = h.rec;
    const s = await started(h, 2);
    h.chunk();
    await until(() => s.frames().length === 2, "new chunk");
    expect(s.frames()).toEqual([4, 5]);
  });

  it("resends a chunk with no reply after 10 s on the same socket", async () => {
    const h = await harness();
    rec = h.rec;
    const s = await started(h);
    h.chunk();
    await until(() => s.frames().length === 1, "sent");
    await h.clock.advance(5_000);
    expect(s.frames()).toEqual([0]);
    await h.clock.advance(6_000);
    expect(s.frames()).toEqual([0, 0]);
    expect(h.sockets).toHaveLength(1);
  });

  it("ended does not clear chunks; only acks do", async () => {
    const h = await harness();
    rec = h.rec;
    const s = await started(h);
    for (let i = 0; i < 4; i++) h.chunk();
    await until(() => s.frames().length === 4, "4 frames");
    for (const seq of [0, 1, 2]) s.msg({ type: "ack", seq });
    s.msg({ type: "stop", reason: "ended", lastSeq: 3, missing: [3] });
    await settle();
    expect((await h.queue.pending("m1")).map((c) => c.seq)).toEqual([3]);
    s.msg({ type: "ack", seq: 3 });
    await until(async () => (await h.queue.pending("m1")).length === 0, "acked");
  });

  it("drop keeps the chunk and stops retrying it", async () => {
    const h = await harness();
    rec = h.rec;
    const s = await started(h);
    h.chunk();
    h.chunk();
    await until(() => s.frames().length === 2, "sent");
    s.msg({ type: "drop", seq: 0, reason: "too_large" });
    s.msg({ type: "ack", seq: 1 });
    await settle();
    await h.clock.advance(30_000);
    expect(s.frames().filter((q) => q === 0)).toHaveLength(1);
    expect((await h.queue.pending("m1")).map((c) => c.seq)).toEqual([0]);
    expect(h.rec.getSnapshot().error).toBe(DROP_ERROR);
    // finishing does not wait for the dropped chunk, and does not delete it
    const done = h.rec.finish();
    await until(() => s.texts().includes("finish:1"), "finish sent");
    s.msg({ type: "stop", reason: "ended", lastSeq: 1, missing: [0] });
    await done;
    expect(h.rec.getSnapshot().state).toBe("stopped");
    expect((await h.queue.pending("m1")).map((c) => c.seq)).toEqual([0]);
  });

  it("4401 fetches a new token and reconnects", async () => {
    const h = await harness();
    rec = h.rec;
    const s = await started(h);
    h.chunk();
    await until(() => s.frames().length === 1, "sent");
    s.drop(4401, "UNAUTHORIZED");
    await h.clock.advance(1_000);
    const s2 = await until(() => h.sockets[1], "second socket");
    expect(h.tokens).toBe(2);
    expect(s2.token).toBe("tok2");
    s2.hello(0);
    await until(() => s2.frames().length === 1, "unacked chunk resent on the new socket");
    expect(s2.frames()).toEqual([0]);
  });

  it("4409 REPLACED stops without reconnect", async () => {
    const h = await harness();
    rec = h.rec;
    const s = await started(h);
    h.chunk();
    await until(() => s.frames().length === 1, "sent");
    s.drop(4409, "REPLACED");
    await h.clock.advance(60_000);
    expect(h.sockets).toHaveLength(1);
    expect(h.tokens).toBe(1);
    expect(h.captureStops).toBe(1);
    const snap = h.rec.getSnapshot();
    expect(snap.state).toBe("stopped");
    expect(snap.error).toBeTruthy();
    expect((await h.queue.pending("m1")).map((c) => c.seq)).toEqual([0]);
  });

  it("4409 NOT_RECORDING and 4403 stop, keeping local chunks", async () => {
    for (const [code, reason] of [[4409, "NOT_RECORDING"], [4403, "FORBIDDEN"], [4404, "NOT_FOUND"]] as const) {
      globalThis.indexedDB = new IDBFactory();
      const h = await harness();
      const s = await started(h);
      h.chunk();
      await until(() => s.frames().length === 1, "sent");
      s.drop(code, reason);
      await h.clock.advance(30_000);
      expect(h.sockets).toHaveLength(1);
      expect(h.rec.getSnapshot()).toMatchObject({ state: "stopped" });
      expect(h.rec.getSnapshot().error).toBeTruthy();
      expect(await h.queue.pending("m1")).toHaveLength(1);
      h.rec.dispose();
    }
  });

  it("4429 before the first open never starts capture", async () => {
    const h = await harness();
    rec = h.rec;
    const p = h.rec.start();
    const s = await until(() => h.sockets[0], "socket");
    s.open(); // the server upgrades, then refuses
    s.drop(4429, "CONCURRENCY");
    await p;
    await h.clock.advance(30_000);
    expect(h.captureStarts).toBe(0);
    expect(h.sockets).toHaveLength(1);
    expect(h.rec.getSnapshot().state).toBe("stopped");
    expect(h.rec.getSnapshot().error).toMatch(/동시에/);
  });

  it("4403 FEATURE_OFF at start shows the server's meeting-permission message, not a generic one", async () => {
    const h = await harness();
    rec = h.rec;
    const p = h.rec.start();
    const s = await until(() => h.sockets[0], "socket");
    s.open();
    s.drop(4403, "FEATURE_OFF");
    await p;
    await h.clock.advance(30_000);
    expect(h.captureStarts).toBe(0);
    expect(h.sockets).toHaveLength(1);
    expect(h.rec.getSnapshot().state).toBe("stopped");
    expect(h.rec.getSnapshot().error).toBe("회의 기능 권한이 없어요. 관리자에게 요청하세요");
  });

  it("backs off 1 s, 2 s, 4 s, 8 s while the network is down, recording on", async () => {
    const h = await harness();
    rec = h.rec;
    const s = await started(h);
    h.online = false;
    s.drop(1006);
    expect(h.rec.getSnapshot().state).toBe("reconnecting");
    const attempts: number[] = [];
    const t0 = h.clock.now();
    let seen = 0;
    const origFetch = h.tokens;
    for (let i = 0; i < 30; i++) {
      await h.clock.advance(500);
      h.chunk();
      const n = h.tokenCalls - 1;
      if (n > seen) {
        seen = n;
        attempts.push(h.clock.now() - t0);
      }
    }
    expect(origFetch).toBe(1);
    expect(attempts.slice(0, 4)).toEqual([1000, 3000, 7000, 15000]);
    await until(async () => (await h.queue.pending("m1")).length === 30, "nothing captured offline was lost");
    expect(h.captureStops).toBe(0);
  });

  it("recorder stops at limitSec while offline and sends finish after reconnect", async () => {
    const h = await harness({ token: { limitSec: 5, warnSec: 2 } });
    rec = h.rec;
    const s = await started(h, 0, { remainingSec: 5 });
    h.chunk();
    await until(() => s.frames().length === 1, "sent");
    s.msg({ type: "ack", seq: 0 });
    h.online = false;
    s.drop(1006);
    for (let i = 1; i <= 3; i++) {
      await h.clock.advance(1000);
      h.chunk();
    }
    expect(h.rec.getSnapshot().warning).toBe(true);
    await h.clock.advance(2000); // 5 s since start: the local timer ends the capture
    expect(h.captureStops).toBe(1);
    expect(h.rec.getSnapshot().state).toBe("finishing");
    expect(await h.queue.pending("m1")).toHaveLength(3);
    h.online = true;
    await h.clock.advance(8000);
    const s2 = await until(() => h.sockets[1], "reconnected");
    s2.hello(1, { remainingSec: 0 });
    await until(() => s2.frames().length === 3, "queued chunks sent");
    expect(s2.frames()).toEqual([1, 2, 3]);
    expect(s2.texts()).toEqual([]); // finish only after the acks
    s2.ackAll();
    await until(() => s2.texts().includes("finish:3"), "finish:3");
    s2.msg({ type: "stop", reason: "ended", lastSeq: 3, missing: [] });
    await until(() => h.rec.getSnapshot().state === "stopped", "stopped");
    expect(await h.queue.meetingsWithPending()).toEqual([]);
  });

  it("stop:limit from the server stops capture, flushes and finishes", async () => {
    const h = await harness();
    rec = h.rec;
    const s = await started(h);
    h.chunk();
    h.chunk();
    await until(() => s.frames().length === 2, "sent");
    s.msg({ type: "stop", reason: "limit" });
    await until(() => h.captureStops === 1, "capture stopped");
    expect(h.rec.getSnapshot().state).toBe("finishing");
    s.ackAll();
    await until(() => s.texts().includes("finish:1"), "finish");
  });

  it("finish is resent on reconnect until ended", async () => {
    const h = await harness();
    rec = h.rec;
    const s = await started(h);
    h.chunk();
    await until(() => s.frames().length === 1, "sent");
    s.ackAll();
    const done = h.rec.finish();
    await until(() => s.texts().includes("finish:0"), "first finish");
    s.drop(1006);
    await h.clock.advance(1000);
    const s2 = await until(() => h.sockets[1], "reconnect 1");
    s2.hello(1);
    await until(() => s2.texts().includes("finish:0"), "finish on reconnect 1");
    s2.drop(1011);
    await h.clock.advance(1000);
    const s3 = await until(() => h.sockets[2], "reconnect 2");
    s3.hello(1);
    await until(() => s3.texts().includes("finish:0"), "finish on reconnect 2");
    s3.msg({ type: "stop", reason: "ended", lastSeq: 0, missing: [] });
    await done;
    expect(h.rec.getSnapshot().state).toBe("stopped");
    await h.clock.advance(60_000);
    expect(h.sockets).toHaveLength(3);
  });

  it("finish is resent on the same socket after 30 s without ended", async () => {
    const h = await harness();
    rec = h.rec;
    const s = await started(h);
    const done = h.rec.finish();
    await until(() => s.texts().length === 1, "first finish");
    await h.clock.advance(20_000);
    expect(s.texts()).toHaveLength(1); // ended can take ~25 s
    await h.clock.advance(11_000);
    expect(s.texts()).toEqual(["finish", "finish"]);
    s.msg({ type: "stop", reason: "ended", lastSeq: -1, missing: [] });
    await done;
    expect(h.sockets).toHaveLength(1);
  });

  it("start during an upload-only resend waits for it, then records on a new connection", async () => {
    const q = await openChunkQueue();
    await q.put("m1", 0, new Uint8Array(CHUNK_BYTES).buffer);
    const h = await harness({ queue: q });
    rec = h.rec;
    const resent = h.rec.resend();
    const s = await until(() => h.sockets[0], "upload socket");
    s.hello(0);
    const recording = h.rec.start();
    await until(() => s.frames().length === 1, "pending sent");
    expect(h.captureStarts).toBe(0);
    s.ackAll();
    await resent;
    const s2 = await until(() => h.sockets[1], "recording socket");
    s2.hello(1);
    await recording;
    expect(h.captureStarts).toBe(1);
    expect(h.rec.getSnapshot().state).toBe("recording");
    h.chunk();
    await until(() => s2.frames().length === 1, "new chunk");
    expect(s2.frames()).toEqual([1]);
  });

  it("late chunks after ended get one more finish, then close", async () => {
    const h = await harness();
    rec = h.rec;
    const s = await started(h);
    h.chunk();
    h.chunk();
    await until(() => s.frames().length === 2, "sent");
    s.msg({ type: "ack", seq: 0 });
    s.drop(1006); // seq 1 un-acked
    const done = h.rec.finish();
    await h.clock.advance(1000);
    const s2 = await until(() => h.sockets[1], "reconnect");
    // the server had already ended the meeting (lost device): hello finished, then ended
    s2.hello(1, { mode: "finished", lastSeq: 0, remainingSec: null });
    s2.msg({ type: "stop", reason: "ended", lastSeq: 0, missing: [] });
    await until(() => s2.frames().length === 1, "late chunk sent");
    s2.msg({ type: "ack", seq: 1 });
    await done;
    expect(s2.texts()).toEqual(["finish:1"]);
    expect(s2.closedBy).toBe(1000);
    expect(await h.queue.meetingsWithPending()).toEqual([]);
  });

  it("keeps at most 32 frames in flight while flushing a backlog", async () => {
    const q = await openChunkQueue();
    for (let seq = 0; seq < 100; seq++) await q.put("m1", seq, new Uint8Array(CHUNK_BYTES).buffer);
    const h = await harness({ queue: q });
    rec = h.rec;
    const s = await started(h);
    await until(() => s.frames().length === 32, "window full");
    await settle();
    expect(s.frames()).toHaveLength(32);
    s.msg({ type: "ack", seq: 0 });
    await until(() => s.frames().length === 33, "next after ack");
    expect(s.frames()[32]).toBe(32);
  });

  it("token refused at start (403) stops with an error and no capture", async () => {
    const h = await harness({ tokenError: () => new TokenError(403, "녹음할 권한이 없습니다") });
    rec = h.rec;
    await h.rec.start();
    expect(h.captureStarts).toBe(0);
    expect(h.sockets).toHaveLength(0);
    expect(h.rec.getSnapshot()).toMatchObject({ state: "stopped", error: "녹음할 권한이 없습니다" });
  });

  it("holds a wake lock while recording and takes a new one when the page is visible again", async () => {
    let visible: (() => void) | null = null;
    const locks: { released: boolean }[] = [];
    const h = await harness({
      wakeLock: {
        request: async () => {
          const l = { released: false, release: async () => void (l.released = true) };
          locks.push(l);
          return l;
        },
        onVisible: (cb) => ((visible = cb), () => (visible = null)),
      },
    });
    rec = h.rec;
    const s = await started(h);
    await until(() => h.rec.getSnapshot().wakeLock, "wake lock held");
    visible!();
    await until(() => locks.length === 2, "re-acquired");
    h.chunk();
    await until(() => s.frames().length === 1, "sent");
    s.ackAll();
    const done = h.rec.finish();
    await until(() => s.texts().includes("finish:0"), "finish");
    s.msg({ type: "stop", reason: "ended", lastSeq: 0, missing: [] });
    await done;
    expect(locks.every((l) => l.released)).toBe(true);
    expect(visible).toBeNull();
    expect(h.rec.getSnapshot().wakeLock).toBe(false);
  });

  it("finish before the first hello never starts capture", async () => {
    const h = await harness();
    rec = h.rec;
    void h.rec.start();
    const s = await until(() => h.sockets[0], "socket");
    const done = h.rec.finish();
    s.hello(0);
    await until(() => s.texts().length === 1, "finish sent");
    expect(s.texts()).toEqual(["finish"]);
    s.msg({ type: "stop", reason: "ended", lastSeq: -1, missing: [] });
    await done;
    expect(h.captureStarts).toBe(0);
  });

  // ── fix round 1 ──

  it("a failed IndexedDB write keeps the chunk in memory, sends it and forgets it on ack", async () => {
    const real = await openChunkQueue();
    let fail = 1;
    const q: ChunkQueue = {
      ...real,
      add: async (m, seq, pcm) => {
        if (fail-- > 0) throw new DOMException("quota", "QuotaExceededError");
        return real.add(m, seq, pcm);
      },
    };
    const h = await harness({ queue: q });
    rec = h.rec;
    const s = await started(h);
    h.chunk(5);
    await until(() => s.frames().length === 1, "sent from memory");
    expect(new Uint8Array(s.sent.find((d) => typeof d !== "string") as ArrayBuffer)[4]).toBe(5);
    expect(await real.pending("m1")).toEqual([]);
    expect(h.rec.getSnapshot()).toMatchObject({ pendingChunks: 1, notice: STORE_NOTICE });
    // resent from memory too, after a reconnect
    s.drop(1006);
    await h.clock.advance(1000);
    const s2 = await until(() => h.sockets[1], "reconnect");
    s2.hello(0);
    await until(() => s2.frames().length === 1, "resent from memory");
    s2.msg({ type: "ack", seq: 0 });
    await until(() => h.rec.getSnapshot().pendingChunks === 0, "acked");
    h.chunk(6); // the store works again
    await until(async () => (await real.pending("m1")).length === 1, "stored normally");
  });

  it("drop conflict keeps the chunk pending and never resends it", async () => {
    const h = await harness();
    rec = h.rec;
    const s = await started(h);
    h.chunk();
    await until(() => s.frames().length === 1, "sent");
    s.msg({ type: "drop", seq: 0, reason: "conflict" });
    await h.clock.advance(30_000);
    expect(s.frames()).toEqual([0]);
    expect((await h.queue.pending("m1")).map((c) => c.seq)).toEqual([0]);
    expect(h.rec.getSnapshot().error).toBe(DROP_ERROR);
  });

  it("another tab holding the meeting lock: terminal, no socket, no capture", async () => {
    const h = await harness({ lock: async () => null });
    rec = h.rec;
    await h.rec.start();
    expect(h.sockets).toHaveLength(0);
    expect(h.captureStarts).toBe(0);
    expect(h.rec.getSnapshot()).toMatchObject({ state: "stopped", error: OTHER_TAB_ERROR });
  });

  it("holds the lock for the session and releases it when stopped", async () => {
    const names: string[] = [];
    let released = 0;
    const h = await harness({ lock: async (name) => (names.push(name), () => void (released += 1)) });
    rec = h.rec;
    const s = await started(h);
    expect(names).toEqual(["mindmap-rec-m1"]);
    expect(released).toBe(0);
    s.drop(4409, "REPLACED");
    await until(() => released === 1, "released");
  });

  it("a seq another tab already stored is never overwritten; the chunk takes the next free seq", async () => {
    const h = await harness();
    rec = h.rec;
    const s = await started(h);
    // another tab (no locks API) wrote seq 0 and 1 meanwhile
    await h.queue.add("m1", 0, new Uint8Array(CHUNK_BYTES).fill(7).buffer);
    await h.queue.add("m1", 1, new Uint8Array(CHUNK_BYTES).fill(7).buffer);
    h.chunk(3);
    await until(async () => (await h.queue.pending("m1")).length === 3, "stored beside theirs");
    expect(new Uint8Array((await h.queue.get("m1", 0))!)[0]).toBe(7);
    expect(new Uint8Array((await h.queue.get("m1", 2))!)[0]).toBe(3);
    await until(() => s.frames().includes(2), "sent as seq 2");
  });

  it("IndexedDB that cannot open: start ends stopped with an error, no socket, no capture", async () => {
    const h = await harness({ queue: Promise.reject(new Error("InvalidStateError")) });
    rec = h.rec;
    await h.rec.start();
    expect(h.sockets).toHaveLength(0);
    expect(h.captureStarts).toBe(0);
    expect(h.rec.getSnapshot()).toMatchObject({ state: "stopped", error: QUEUE_ERROR });
  });

  it("IndexedDB failing at hello: stopped, socket closed (server lost-device path), no capture", async () => {
    const real = await openChunkQueue();
    const q: ChunkQueue = { ...real, pendingSeqs: async () => Promise.reject(new Error("closed")) };
    const h = await harness({ queue: q });
    rec = h.rec;
    const p = h.rec.start();
    const s = await until(() => h.sockets[0], "socket");
    s.hello(0);
    await p;
    expect(h.captureStarts).toBe(0);
    expect(s.closedBy).not.toBeNull();
    expect(h.rec.getSnapshot()).toMatchObject({ state: "stopped", error: QUEUE_ERROR });
  });

  it("no chunk for 5 s: warns and tries resume once", async () => {
    const h = await harness();
    rec = h.rec;
    await started(h);
    h.chunk();
    await h.clock.advance(4000);
    expect(h.rec.getSnapshot().notice).toBeNull();
    await h.clock.advance(2000);
    expect(h.rec.getSnapshot().notice).toBe(STALL_NOTICE);
    await h.clock.advance(10_000);
    expect(h.resumes).toBe(1);
    h.chunk();
    await until(() => h.rec.getSnapshot().notice === null, "cleared by a new chunk");
  });

  it("start right after a stop keeps the flushed tail chunk", async () => {
    const h = await harness({ slowStop: true });
    rec = h.rec;
    const s = await started(h);
    h.chunk();
    await until(() => s.frames().length === 1, "sent");
    s.drop(4403, "FORBIDDEN"); // terminal: capture.stop() is still flushing
    const again = h.rec.start();
    h.releaseStop();
    const s2 = await until(() => h.sockets[1], "second session");
    s2.hello(1);
    await again;
    await until(() => s2.frames().length === 2, "both chunks sent");
    expect(s2.frames()).toEqual([0, 1]);
    const tail = await h.queue.get("m1", 1);
    expect(tail!.byteLength).toBe(CHUNK_BYTES);
    expect(new Uint8Array(tail!)[0]).toBe(9);
  });

  it("asks for persistent storage once", async () => {
    const h = await harness();
    rec = h.rec;
    const s = await started(h);
    s.drop(4403, "FORBIDDEN");
    const p = h.rec.start();
    const s2 = await until(() => h.sockets[1], "again");
    s2.hello(0);
    await p;
    expect(h.persists).toBe(1);
  });

  it("resend uploads pending chunks of a finished meeting and finishes it", async () => {
    const q = await openChunkQueue();
    for (const seq of [3, 5]) await q.put("m1", seq, new Uint8Array(CHUNK_BYTES).buffer);
    const h = await harness({ queue: q });
    rec = h.rec;
    const p = h.rec.resend();
    const s = await until(() => h.sockets[0], "socket");
    s.hello(6, { mode: "finished", lastSeq: 5, remainingSec: null });
    s.msg({ type: "stop", reason: "ended", lastSeq: 5, missing: [3] });
    await until(() => s.frames().length === 2, "sent");
    s.ackAll();
    await p;
    expect(s.texts()).toEqual(["finish:5"]);
    expect(h.captureStarts).toBe(0);
    expect(await q.meetingsWithPending()).toEqual([]);
  });

  it("microphone refused after hello: the meeting is ended with resend() then finish() (Task 8 recovery)", async () => {
    const h = await harness({ micDenied: () => true });
    rec = h.rec;
    const p = h.rec.start();
    const s = await until(() => h.sockets[0], "socket");
    s.hello(0);
    await p;
    expect(h.rec.getSnapshot().state).toBe("stopped");
    expect(h.rec.getSnapshot().error).toMatch(/마이크/);
    // finish() alone is a no-op from stopped
    await h.rec.finish();
    expect(h.sockets).toHaveLength(1);
    // resend reconnects without capturing and goes back to idle (the meeting still records on the server)
    const r = h.rec.resend();
    const s2 = await until(() => h.sockets[1], "resend socket");
    s2.hello(0);
    await r;
    expect(h.rec.getSnapshot().state).toBe("idle");
    const f = h.rec.finish();
    const s3 = await until(() => h.sockets[2], "finish socket");
    s3.hello(0);
    await until(() => s3.texts().length > 0, "finish sent");
    expect(s3.texts()[0]).toMatch(/^finish/);
    s3.msg({ type: "stop", reason: "ended", lastSeq: null, missing: [] });
    await f;
    expect(h.rec.getSnapshot().state).toBe("stopped");
    expect(h.captureStarts).toBe(0);
  });

  it("microphone refused after hello: start() again records once the permission is given", async () => {
    let denied = true;
    const h = await harness({ micDenied: () => denied });
    rec = h.rec;
    const p = h.rec.start();
    const s = await until(() => h.sockets[0], "socket");
    s.hello(0);
    await p;
    expect(h.rec.getSnapshot().state).toBe("stopped");
    denied = false;
    const p2 = h.rec.start();
    const s2 = await until(() => h.sockets[1], "retry socket");
    s2.hello(0);
    await p2;
    await until(() => h.rec.getSnapshot().state === "recording", "recording");
    expect(h.rec.getSnapshot().error).toBeNull();
    expect(h.captureStarts).toBe(1);
  });
});
