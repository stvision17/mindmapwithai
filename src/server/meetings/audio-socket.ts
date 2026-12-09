import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { and, count, eq, inArray, isNull, lt, max, ne, or } from "drizzle-orm";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { meeting, meetingSegment, user } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { hasFeature } from "@/server/authz/features";
import { getMeetingAccess, meetingSettings, monthlyLimitReached, type Meeting, type MeetingStatus } from "./service";
import { ASSEMBLY_RETRY_ERROR, acceptsAudio, liveLimits, verifyMeetingToken, type LiveLimits } from "./audio-auth";
import { BYTES_PER_SEC, assembleWav, audioStale, storeChunk, storedSeqs } from "./files";
import { normalizeTheme } from "@/lib/theme";
import { publish, type MeetingEvent, type SegmentDto } from "./events";
import type { LiveStt, SttClient, SttSegment } from "./stt-client";
import type { CollabHandle } from "@/server/runtime";
import type { KeyedQueue } from "@/server/mcp/tools";
import type { AiClient } from "@/server/ai/client";
import { getAi } from "@/server/ai/runtime";
import { meetingsEnabled } from "./flag";
import { ensureMeetingMap } from "./map";
import { meetingHotwords } from "./materials";
import { generateInterimReport, interimPeriodMs, startInterimTimer, stopInterimTimer } from "./ai";

export interface MeetingAudioDeps {
  db: DB;
  stt: SttClient;
  now?: () => Date;
  /** Called after a recording was assembled and set to `queued` (also after late chunks re-assembled it). */
  onRecordingFinished?: (id: string) => void;
  /** Tests: fixed limits in seconds instead of the admin settings (`limitSec` is written to the meeting at start). */
  limitsOverride?: LiveLimits;
  /** HMAC secret for the audio tokens (default BETTER_AUTH_SECRET). */
  secret?: string;
  /** Limit / lost-device / re-assembly retry check interval (default 1 s). */
  tickMs?: number;
  /** Tests: replaces `assembleWav` (e.g. to fail once). */
  assemble?: typeof assembleWav;
  /** First delay (ms) before retrying restart recovery when the DB is not reachable yet (doubles up to 30 s; default 2 s). */
  dbRetryMs?: number;
  /**
   * Meeting AI (server.ts passes these when meetings are on). With `mapWrites` set and meetingsEnabled(): the first
   * `ready → recording` creates the meeting map, and each recording meeting gets one interim timer. Absent = neither.
   */
  collab?: CollabHandle | null;
  mapWrites?: KeyedQueue;
  /** AI clients read at tick time (default the process-wide getAi()). */
  aiClients?: () => { api: AiClient | null; cli: AiClient | null };
  /** Tests: interim period (default meeting.interimMinutes, or MEETING_INTERIM_SEC with STT_FAKE=1). */
  interimMs?: number;
  /** Tests: replaces the interim run (default generateInterimReport). */
  interimTick?: (meetingId: string) => Promise<unknown>;
  /** Tests: wait before the retry of a failed live-session swap (default 1 s). */
  reopenDelayMs?: number;
}

export interface MeetingAudioHandle {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** Adds `extendSec` to the meeting's limit, up to `hardCapSec`; MEETING_LIMIT when nothing is left to add. */
  extend(u: SessionUser, meetingId: string): Promise<{ limitSec: number }>;
  /** The current `status` event for a meeting (SSE connect). */
  statusEvent(m: Meeting): MeetingEvent;
  /** The meeting's materials changed: reload its hotwords; a recording with a live session swaps it (no audio lost). No-op otherwise. */
  refreshHotwords(meetingId: string): Promise<void>;
  /** Closes sockets, waits for pending chunk writes; recordings stay `recording`. */
  destroy(): Promise<void>;
}

/**
 * `/meeting-audio?token=...[&meetingId=...]`
 * - client -> server binary: 4-byte big-endian seq + PCM16LE 16 kHz mono (normally 1 s); text `finish` / `finish:<lastSeq>`.
 * - server -> client:
 *   - `{type:"hello", nextSeq, mode:"recording"|"finished", lastSeq|null, remainingSec|null}` first on every connect.
 *     `nextSeq` = highest stored seq + 1: a recorder continues numbering from there, never restarts at 0
 *     (a reused seq is already stored, so it is acked without storing the new audio).
 *   - `{type:"ack",seq}` only once that seq is on disk (or already was). The client deletes a chunk
 *     only on its own ack.
 *   - `{type:"drop",seq,reason}` for a frame that will never be stored: `out_of_range` (seq > max(hardCapSec, limitSec) + 60),
 *     `empty` (no PCM), `too_large` (PCM > 2 s), `finished` (reserved: meeting no longer takes audio),
 *     `conflict` (that seq is already stored with different bytes — e.g. another device reused it; the
 *     client keeps its chunk).
 *   - `{type:"limit",remainingSec}`, `{type:"stop",reason:"limit"}`.
 *   - `{type:"stop",reason:"ended",lastSeq,missing}`: the finish was processed; `missing` lists seqs <= lastSeq
 *     not stored. It is not a licence to delete un-acked chunks: send those (they fill `missing`).
 * - More than 120 frames waiting for one meeting: the socket is closed 1013 TRY_AGAIN_LATER (reconnect, resend un-acked).
 * - After a finish, chunks are still accepted up to the bound: holes and a tail beyond lastSeq
 *   (which raises lastSeq) are stored, re-assembled and requeued.
 */
export type DropReason = "out_of_range" | "finished" | "empty" | "too_large" | "conflict";

/** Close codes sent to the browser recorder. */
export const CLOSE = {
  UNAUTHORIZED: 4401,
  FORBIDDEN: 4403,
  NOT_FOUND: 4404,
  CONFLICT: 4409,
  LIMIT: 4429,
} as const;

const MAX_PAYLOAD = 1024 * 1024;
const PING_MS = 30_000;
const LIVE_END_TIMEOUT_MS = 25_000;
const DESTROY_WAIT_MS = 3_000;
const MS_PER_SEQ = 1000;
/** Chunks may run ahead of the server's clock by this much (browser buffering, clock skew). */
const SEQ_SLACK = 60;
const MAX_CHUNK_BYTES = 2 * BYTES_PER_SEC;
const RETRY_FIRST_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
/** Frames waiting on one meeting's queue before the socket is told to back off (1013). */
const MAX_PENDING_FRAMES = 120;
/** Consecutive assembly failures after which the meeting is set `failed` (freeing its concurrency slot); retries go on. */
const FAIL_AFTER = 3;
export { ASSEMBLY_RETRY_ERROR };

interface State {
  id: string;
  mode: "recording" | "finished";
  socket: WebSocket | null;
  /** ms; set while a recording meeting has no socket. */
  disconnectedAt: number | null;
  startedAt: number;
  limitSec: number;
  limits: LiveLimits;
  warned: boolean;
  /** ms when `stop: limit` was first sent; the client then has `lostDeviceSec` to send `finish`. */
  stopAt: number | null;
  /** Recording: unknown until finish. Finished: the meeting's lastSeq. */
  lastSeq: number;
  highestStored: number;
  lastForwarded: number;
  /** Meeting time of the first chunk sent to the current live STT session. */
  offsetMs: number | null;
  live: LiveStt | null;
  liveOpening: boolean;
  sttLive: boolean;
  liveSeq: number;
  /** Chunks changed since the last successful assembly (or it failed): assemble + requeue pending. */
  lateDirty: boolean;
  /** Finished as a lost device and no tail chunk has arrived since: hasGaps stays true. */
  lostTail: boolean;
  /** After a failed assembly: retry at this time (ms); the delay doubles up to 5 min. */
  retryAt: number | null;
  retryDelay: number;
  /** Consecutive failed assembly attempts. */
  failures: number;
  ending: boolean;
  /** Frames, finish and late re-assembly run one at a time per meeting. */
  queue: Promise<void>;
  /** Frames enqueued and not yet processed. */
  pendingFrames: number;
  segWrites: Promise<void>;
  hotwords: string[];
  /** Sockets that were already sent `limit` / `stop: limit`. */
  sentLimit: WeakSet<WebSocket>;
  sentStop: WeakSet<WebSocket>;
  /** meeting.mapId (status events carry it); set once the meeting map is created. */
  mapId: string | null;
}

type Reject = { code: number; reason: string };

const send = (ws: WebSocket | null, msg: Record<string, unknown>) => {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
};

const toBuffer = (d: RawData): Buffer =>
  Array.isArray(d) ? Buffer.concat(d) : d instanceof ArrayBuffer ? Buffer.from(d) : (d as Buffer);

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let t: Parameters<typeof clearTimeout>[0];
  const timeout = new Promise<undefined>((r) => (t = setTimeout(r, ms)));
  return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}

export function createMeetingAudioServer(deps: MeetingAudioDeps): MeetingAudioHandle {
  const { db, stt } = deps;
  const now = deps.now ?? (() => new Date());
  const ms = () => now().getTime();
  const onFinished = deps.onRecordingFinished ?? (() => {});
  const assemble = deps.assemble ?? assembleWav;
  const secret = () => deps.secret ?? process.env.BETTER_AUTH_SECRET ?? "";
  const states = new Map<string, State>();
  /** Meeting AI is wired (server.ts) and the feature is on: map creation + interim timers. */
  const meetingAiOn = () => !!deps.mapWrites && meetingsEnabled();
  const interimTick =
    deps.interimTick ??
    ((id: string) => {
      const ai = deps.aiClients?.() ?? getAi();
      return generateInterimReport({ db, api: ai.api, cli: ai.cli, collab: deps.collab ?? null, mapWrites: deps.mapWrites!, now }, id);
    });
  const ensureInterimTimer = (id: string) => {
    if (!meetingAiOn() || destroyed) return;
    startInterimTimer(id, async () => deps.interimMs ?? (await interimPeriodMs(db)), () => interimTick(id));
  };
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });
  const alive = new WeakMap<WebSocket, boolean>();
  let destroyed = false;

  // meeting starts (concurrency check + status change) and restart recovery run one at a time
  let lock: Promise<unknown> = Promise.resolve();
  const withLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = lock.then(fn);
    lock = p.catch(() => {});
    return p;
  };

  const limitsFor = async () => deps.limitsOverride ?? (await liveLimits(db));

  function run(s: State, fn: () => Promise<void>): Promise<void> {
    const p = s.queue.then(fn).catch((e) => console.error(`[meeting-audio] ${s.id}`, e));
    s.queue = p;
    return p;
  }

  /**
   * Highest seq a recording can have: one chunk per second up to the hard cap, plus slack. Independent of
   * the server clock (the browser numbers chunks from its own start and may buffer before connecting).
   * Keeps a stray seq or `finish:<huge>` from writing gigabytes of silence. Bounded by the meeting's own
   * limit too (I-3): a meeting extended before the admin lowered the cap keeps taking its late chunks.
   */
  function maxSeq(s: State): number {
    return Math.ceil(Math.max(s.limits.hardCapSec, s.limitSec)) + SEQ_SLACK;
  }

  function remainingSec(s: State): number {
    return Math.max(0, Math.ceil(s.limitSec - (ms() - s.startedAt) / 1000));
  }

  function publishStatus(s: State, status: MeetingStatus, progress = 0, error?: string) {
    const e: MeetingEvent = { type: "status", status, progress, sttLive: s.sttLive, deviceConnected: !!s.socket, mapId: s.mapId };
    if (error) e.error = error;
    if (s.mode === "recording") e.remainingSec = remainingSec(s);
    publish(s.id, e);
  }

  async function newState(m: Meeting, mode: State["mode"]): Promise<State> {
    const seqs = await storedSeqs(m.id);
    const highest = seqs.length ? seqs[seqs.length - 1] : -1;
    const [{ top }] = await db
      .select({ top: max(meetingSegment.seq) })
      .from(meetingSegment)
      .where(and(eq(meetingSegment.meetingId, m.id), eq(meetingSegment.kind, "live")));
    return {
      id: m.id,
      mode,
      socket: null,
      disconnectedAt: ms(),
      startedAt: m.startedAt?.getTime() ?? ms(),
      limitSec: m.limitSec,
      limits: await limitsFor(),
      warned: false,
      stopAt: null,
      lastSeq: m.lastSeq ?? highest,
      highestStored: highest,
      lastForwarded: highest, // never re-transcribe what an earlier process already had
      offsetMs: null,
      live: null,
      liveOpening: false,
      sttLive: m.sttLiveAvailable,
      liveSeq: (top ?? -1) + 1,
      lateDirty: false,
      lostTail: false,
      retryAt: null,
      retryDelay: RETRY_FIRST_MS,
      failures: 0,
      ending: false,
      queue: Promise.resolve(),
      pendingFrames: 0,
      segWrites: Promise.resolve(),
      hotwords: await meetingHotwords(db, m.id),
      sentLimit: new WeakSet(),
      sentStop: new WeakSet(),
      mapId: m.mapId,
    };
  }

  // ── live STT ────────────────────────────────────────────────────────────────────────────

  async function markSttDown(s: State) {
    if (!s.sttLive) return;
    s.sttLive = false;
    await db.update(meeting).set({ sttLiveAvailable: false }).where(eq(meeting.id, s.id));
    if (s.mode === "recording") publishStatus(s, "recording");
  }

  async function saveFinals(s: State, segs: SttSegment[]) {
    const off = s.offsetMs ?? 0;
    const parts = segs
      .filter((g) => g.text.trim())
      .map((g) => ({
        startMs: Math.round(off + g.startMs),
        endMs: Math.round(off + g.endMs),
        text: g.text.trim(),
      }));
    if (!parts.length) return;
    // (meeting, kind, seq) is unique: on a conflict (another writer took the seq) re-read the top seq and retry.
    let saved: (typeof meetingSegment.$inferSelect)[] = [];
    let todo = parts;
    for (let attempt = 0; attempt < 5 && todo.length; attempt++) {
      const rows = todo.map((g) => ({ meetingId: s.id, kind: "live" as const, seq: s.liveSeq++, ...g }));
      const got = await db.insert(meetingSegment).values(rows).onConflictDoNothing().returning();
      saved = saved.concat(got);
      if (got.length === rows.length) break;
      const taken = new Set(got.map((r) => r.seq));
      todo = rows.filter((r) => !taken.has(r.seq)).map(({ startMs, endMs, text }) => ({ startMs, endMs, text }));
      const [{ top }] = await db
        .select({ top: max(meetingSegment.seq) })
        .from(meetingSegment)
        .where(and(eq(meetingSegment.meetingId, s.id), eq(meetingSegment.kind, "live")));
      s.liveSeq = Math.max(s.liveSeq, (top ?? -1) + 1);
    }
    if (!saved.length) return;
    const segments: SegmentDto[] = saved
      .sort((a, b) => a.seq - b.seq)
      .map((r) => ({ id: r.id, kind: r.kind, seq: r.seq, startMs: r.startMs, endMs: r.endMs, text: r.text, speaker: r.speaker }));
    publish(s.id, { type: "final", segments });
  }

  /**
   * Opens the meeting's live STT session (runs on the meeting queue, so early frames wait for it).
   * A failed health check, failed open or unexpected close sets sttLiveAvailable=false for the rest
   * of this recording; there is no automatic reopen — the full pass after the recording covers it.
   */
  async function openLive(s: State, soft = false): Promise<boolean> {
    s.liveOpening = true;
    // `soft` (a hotwords swap): a failure is reported to the caller, which may retry; it does not turn live STT off
    const down = async () => {
      if (!soft) await markSttDown(s);
      return false;
    };
    try {
      if (s.live || !s.sttLive || s.mode !== "recording" || destroyed) return false;
      if (!(await stt.health())) return await down();
      let live: LiveStt;
      try {
        live = await stt.openLive(s.hotwords);
      } catch (e) {
        console.warn(`[meeting-audio] ${s.id} live STT unavailable`, (e as Error).message);
        return await down();
      }
      if (s.mode !== "recording" || destroyed) {
        live.end().catch(() => {});
        return false;
      }
      s.live = live;
      s.offsetMs = null;
      live.onPartial((text, startMs) => {
        if (!destroyed) publish(s.id, { type: "partial", text, startMs: Math.round((s.offsetMs ?? 0) + startMs) });
      });
      live.onFinal((segs) => {
        if (destroyed) return;
        s.segWrites = s.segWrites.then(() => saveFinals(s, segs)).catch((e) => console.error("[meeting-audio] live segment", e));
      });
      live.onClose((err) => {
        // a session swapped out by refreshHotwords is no longer s.live: its close is not an STT failure
        const current = s.live === live;
        if (current) s.live = null;
        if (current && err && !s.ending && !destroyed) {
          console.warn(`[meeting-audio] ${s.id} live STT closed`, err.message);
          markSttDown(s).catch((e) => console.error(e));
        }
      });
      return true;
    } finally {
      s.liveOpening = false;
    }
  }

  /**
   * Materials changed (upload / delete): reloads the meeting's hotwords and, when they differ and a live session is
   * open, swaps the session on the meeting queue. Frames wait on the same queue, so no audio is lost; the old
   * session's tail final is saved with the old offset before the new session (which resets it) opens.
   */
  async function refreshHotwords(meetingId: string): Promise<void> {
    const s = states.get(meetingId);
    if (!s || s.mode !== "recording" || !s.sttLive || destroyed) return;
    await run(s, async () => {
      if (s.mode !== "recording" || s.ending || !s.sttLive || destroyed) return;
      // read here, on the queue, so two quick changes apply in the order they were made
      const next = await meetingHotwords(db, meetingId);
      if (next.join(",") === s.hotwords.join(",")) return;
      const previous = s.hotwords;
      s.hotwords = next;
      const old = s.live;
      if (!old) return; // not open (yet): the next openLive uses the new words
      s.live = null; // before end(): the old session's close is not a failure (see onClose)
      await withTimeout(old.end().catch(() => {}), LIVE_END_TIMEOUT_MS);
      await s.segWrites;
      // a failed swap must not end live captions: retry once, then fall back to the previous words
      if (await openLive(s, true)) return;
      if (s.mode !== "recording" || destroyed) return;
      await new Promise((r) => setTimeout(r, deps.reopenDelayMs ?? 1_000));
      if (await openLive(s, true)) return;
      if (s.mode !== "recording" || destroyed) return;
      s.hotwords = previous;
      await openLive(s);
    });
  }

  // ── limits ──────────────────────────────────────────────────────────────────────────────

  function checkLimit(s: State) {
    if (s.mode !== "recording") return;
    const remaining = s.limitSec - (ms() - s.startedAt) / 1000;
    if (remaining <= 0) {
      s.stopAt ??= ms();
      if (s.socket && !s.sentStop.has(s.socket)) {
        s.sentStop.add(s.socket);
        send(s.socket, { type: "stop", reason: "limit" });
      }
    } else if (remaining <= s.limits.warnSec) {
      const r = Math.ceil(remaining);
      if (!s.warned) {
        s.warned = true;
        publish(s.id, { type: "warn", remainingSec: r });
      }
      if (s.socket && !s.sentLimit.has(s.socket)) {
        s.sentLimit.add(s.socket);
        send(s.socket, { type: "limit", remainingSec: r });
      }
    }
  }

  // ── finish ──────────────────────────────────────────────────────────────────────────────

  async function finish(s: State, clientLastSeq: number, lostDevice: boolean) {
    if (s.mode !== "recording") return;
    s.ending = true;
    const live = s.live;
    s.live = null;
    if (live) await withTimeout(live.end().catch(() => {}), LIVE_END_TIMEOUT_MS);
    await s.segWrites;
    const last = Math.min(Math.max(clientLastSeq, s.highestStored), maxSeq(s));
    try {
      await db.update(meeting).set({ endedAt: now(), lastSeq: last }).where(eq(meeting.id, s.id));
    } catch (e) {
      s.ending = false; // still recording: the next finish or lost-device tick tries again
      throw e;
    }
    s.mode = "finished";
    stopInterimTimer(s.id); // all three ways to finish (client, limit, lost device) come through here
    s.lastSeq = last;
    s.stopAt = null;
    s.ending = false;
    s.lostTail = lostDevice;
    s.lateDirty = true;
    // finish is processed even if assembly has to be retried; the client still deletes only acked chunks
    await sendEnded(s, s.socket);
    await assembleAndQueue(s);
  }

  /**
   * Builds audio.wav from 0..lastSeq, then `queued` + onRecordingFinished. A failed attempt (assembly or
   * the status update) stays dirty and is retried by the ticker (with backoff) and on the next finish /
   * socket close. The first failure writes ASSEMBLY_RETRY_ERROR to the meeting; after FAIL_AFTER in a row
   * the meeting becomes `failed` (no longer counts as a live recording). A later success requeues and
   * clears the error.
   * A meeting the final pass is working on (transcribing / diarizing / reporting) keeps its status: only the
   * audio fields change, and onRecordingFinished asks the queue to run it once more after the current job
   * (the job reads its own copy of audio.wav). A `done` meeting is requeued: new audio must be transcribed.
   */
  async function assembleAndQueue(s: State) {
    if (s.mode !== "finished" || !s.lateDirty) return;
    s.lateDirty = false;
    let requeued: boolean;
    try {
      const wav = await assemble(s.id, s.lastSeq);
      const audio = { durationMs: wav.durationMs, lastSeq: s.lastSeq, hasGaps: s.lostTail || wav.missing.length > 0 };
      const r = await db
        .update(meeting)
        .set({ status: "queued", progress: 0, error: null, ...audio })
        .where(and(
          eq(meeting.id, s.id),
          or(
            inArray(meeting.status, ["recording", "queued", "done"]),
            and(eq(meeting.status, "failed"), eq(meeting.error, ASSEMBLY_RETRY_ERROR)),
          ),
        ))
        .returning({ id: meeting.id, mapId: meeting.mapId });
      requeued = r.length > 0;
      // the final pass may have created the map since this state was made: the status event carries the current one
      if (requeued) s.mapId = r[0].mapId;
      if (!requeued) await db.update(meeting).set(audio).where(eq(meeting.id, s.id));
    } catch (e) {
      s.lateDirty = true;
      s.failures += 1;
      s.retryAt = ms() + s.retryDelay;
      console.error(
        `[meeting-audio] ${s.id} assembly attempt ${s.failures} failed; retry in ${s.retryDelay / 1000}s`,
        e,
      );
      s.retryDelay = Math.min(s.retryDelay * 2, RETRY_MAX_MS);
      await reportAssemblyFailure(s).catch((e2) => console.error(`[meeting-audio] ${s.id} failure report`, e2));
      return;
    }
    s.failures = 0;
    s.retryAt = null;
    s.retryDelay = RETRY_FIRST_MS;
    if (requeued) publishStatus(s, "queued");
    onFinished(s.id);
  }

  /** Raises the stored lastSeq of a finished meeting (never lowers it). */
  async function persistLastSeq(s: State, seq: number) {
    await db
      .update(meeting)
      .set({ lastSeq: seq })
      .where(and(eq(meeting.id, s.id), or(isNull(meeting.lastSeq), lt(meeting.lastSeq, seq))));
  }

  /**
   * Touches the row only while it is still this recording's to report on: status `recording` (conditional
   * UPDATE, so a concurrent status change wins). A meeting already `failed` by assembly keeps its row; any
   * other status (queued, processing, done…) is left alone — the failed late re-assembly is only logged and retried.
   */
  async function reportAssemblyFailure(s: State) {
    const stillRecording = and(eq(meeting.id, s.id), eq(meeting.status, "recording"));
    if (s.failures >= FAIL_AFTER) {
      // the transition only: later failures find the row `failed` and change nothing
      const r = await db
        .update(meeting)
        .set({ status: "failed", error: ASSEMBLY_RETRY_ERROR })
        .where(stillRecording)
        .returning({ id: meeting.id });
      if (r.length) publishStatus(s, "failed", 0, ASSEMBLY_RETRY_ERROR);
      return;
    }
    const [r] = await db
      .update(meeting)
      .set({ error: ASSEMBLY_RETRY_ERROR })
      .where(and(stillRecording, or(isNull(meeting.error), ne(meeting.error, ASSEMBLY_RETRY_ERROR))))
      .returning({ status: meeting.status, progress: meeting.progress });
    if (r) publishStatus(s, r.status, r.progress, ASSEMBLY_RETRY_ERROR);
  }

  /**
   * `stop: ended` with the meeting's lastSeq and the seqs <= lastSeq that are not stored. Never throws: a busy
   * chunk folder (EBUSY / EPERM) only skips this `ended` (the recorder resends `finish`); it must not keep
   * `finish` from assembling.
   */
  async function sendEnded(s: State, ws: WebSocket | null) {
    if (!ws || ws.readyState !== ws.OPEN) return;
    let stored: number[];
    try {
      stored = await storedSeqs(s.id);
    } catch (e) {
      console.warn(`[meeting-audio] ${s.id} ended not sent (chunk folder unreadable)`, (e as Error).message);
      return;
    }
    const have = new Set(stored);
    const missing: number[] = [];
    for (let q = 0; q <= s.lastSeq; q++) if (!have.has(q)) missing.push(q);
    send(ws, { type: "stop", reason: "ended", lastSeq: s.lastSeq, missing });
  }

  // ── frames ──────────────────────────────────────────────────────────────────────────────

  async function onFrame(s: State, ws: WebSocket, buf: Buffer) {
    if (buf.length < 4) return;
    const seq = buf.readUInt32BE(0);
    const pcm = buf.subarray(4);
    const drop = (reason: DropReason) => {
      console.warn(`[meeting-audio] ${s.id} dropped seq ${seq}: ${reason}`);
      send(ws, { type: "drop", seq, reason });
    };
    if (seq > maxSeq(s)) return drop("out_of_range");
    if (!pcm.length) return drop("empty");
    if (pcm.length > MAX_CHUNK_BYTES) return drop("too_large");
    if (s.mode === "finished") {
      // late chunk: a hole in 0..lastSeq, or a tail the browser recorded after a lost-device finish
      const r = await storeChunk(s.id, seq, pcm);
      if (r === "conflict") return drop("conflict");
      if (r === "stored") {
        s.lateDirty = true;
        s.highestStored = Math.max(s.highestStored, seq);
      }
      if (seq > s.lastSeq) {
        // persisted before the ack: after a restart, recovery assembles up to it (I-2); a failed write is not acked
        await persistLastSeq(s, seq);
        s.lastSeq = seq;
        s.lostTail = false;
        s.lateDirty = true;
      }
      send(ws, { type: "ack", seq });
      return;
    }
    const r = await storeChunk(s.id, seq, pcm);
    if (r === "conflict") return drop("conflict");
    send(ws, { type: "ack", seq });
    if (r === "stored") {
      s.highestStored = Math.max(s.highestStored, seq);
      if (seq > s.lastForwarded) {
        s.lastForwarded = seq;
        // only a new highest seq reaches live STT, so a delayed resend never enters the live transcript
        if (s.live && s.sttLive) {
          s.offsetMs ??= seq * MS_PER_SEQ;
          s.live.send(pcm);
        }
      }
    }
    checkLimit(s);
  }

  async function onFinishText(s: State, ws: WebSocket, n: number | null) {
    if (s.mode === "recording") return finish(s, n ?? s.highestStored, false);
    if (n !== null && n > s.lastSeq && n <= maxSeq(s)) {
      // the client recorded further than the server knew (lost-device finish): extend; holes become gaps
      await persistLastSeq(s, n);
      s.lastSeq = n;
      s.lostTail = false;
      s.lateDirty = true;
    }
    await assembleAndQueue(s);
    await sendEnded(s, ws);
  }

  // ── connections ─────────────────────────────────────────────────────────────────────────

  async function sessionUser(userId: string): Promise<SessionUser | null> {
    const [u] = await db.select().from(user).where(eq(user.id, userId)).limit(1);
    if (!u || u.status !== "active" || u.banned || u.mustChangePassword) return null;
    return { id: u.id, username: u.username ?? "", nickname: u.name, role: u.role, mustChangePassword: false, theme: normalizeTheme(u.theme) };
  }

  /** Starts a `ready` meeting: concurrency and monthly limits, then status `recording`. */
  async function startMeeting(m: Meeting, userId: string): Promise<State | Reject> {
    const settings = await meetingSettings(db);
    const [{ n }] = await db
      .select({ n: count() })
      .from(meeting)
      .where(and(eq(meeting.status, "recording"), isNull(meeting.deletedAt), ne(meeting.id, m.id)));
    if (n >= settings.maxConcurrent) return { code: CLOSE.LIMIT, reason: "CONCURRENCY" };
    if (await monthlyLimitReached(db, userId, now(), 0)) {
      return { code: CLOSE.LIMIT, reason: "MONTHLY_LIMIT" };
    }
    const at = now();
    const limits = await limitsFor();
    const limitSec = deps.limitsOverride ? deps.limitsOverride.limitSec : m.limitSec;
    // only a live `ready` meeting: one hidden meanwhile (its map sent to the trash) cannot start
    const started = await db
      .update(meeting)
      .set({ status: "recording", startedAt: at, limitSec, sttLiveAvailable: true, hasGaps: false, error: null })
      .where(and(eq(meeting.id, m.id), eq(meeting.status, "ready"), isNull(meeting.deletedAt)))
      .returning({ id: meeting.id });
    if (!started.length) return { code: CLOSE.NOT_FOUND, reason: "NOT_FOUND" };
    const s = await newState({ ...m, status: "recording", startedAt: at, limitSec, sttLiveAvailable: true }, "recording");
    s.limits = limits;
    states.set(m.id, s);
    if (meetingAiOn()) {
      // the first ready → recording creates the meeting map (fire-and-forget; ensureMeetingMap logs failures)
      void ensureMeetingMap(db, m.id, { fallbackUserId: userId }).then((mapId) => {
        if (mapId) s.mapId = mapId;
      });
    }
    return s;
  }

  async function authenticate(req: IncomingMessage): Promise<State | Reject> {
    const q = new URL(req.url ?? "/", "http://localhost").searchParams;
    const tok = verifyMeetingToken(secret(), q.get("token") ?? "", ms());
    if (!tok) return { code: CLOSE.UNAUTHORIZED, reason: "UNAUTHORIZED" };
    const param = q.get("meetingId");
    if (param && param !== tok.meetingId) return { code: CLOSE.UNAUTHORIZED, reason: "UNAUTHORIZED" };
    const u = await sessionUser(tok.userId);
    if (!u) return { code: CLOSE.UNAUTHORIZED, reason: "UNAUTHORIZED" };
    let m: Meeting;
    try {
      const r = await getMeetingAccess(db, u, tok.meetingId);
      if (r.access !== "manage") return { code: CLOSE.FORBIDDEN, reason: "FORBIDDEN" };
      m = r.meeting;
    } catch (e) {
      if (e instanceof AppError && e.code === "NOT_FOUND") return { code: CLOSE.NOT_FOUND, reason: "NOT_FOUND" };
      throw e;
    }
    // `failed` only when it was audio assembly that failed (late chunks may complete it); never a pipeline failure
    if (!acceptsAudio(m)) {
      return { code: CLOSE.CONFLICT, reason: "NOT_RECORDING" };
    }
    // starting a recording needs the creator's `meeting` bundle; a recording already under way is never cut off by
    // the switch (reconnects and late chunks go on), only its later AI stages are refused
    if (m.status === "ready" && !(await hasFeature(db, m.createdBy ?? u.id, "meeting"))) {
      return { code: CLOSE.FORBIDDEN, reason: "FEATURE_OFF" };
    }
    return withLock(async () => {
      const known = states.get(m.id);
      if (known) return known;
      if (m.status === "ready") return startMeeting(m, u.id);
      const [fresh] = await db.select().from(meeting).where(eq(meeting.id, m.id)).limit(1);
      if (isEndedRow(fresh)) return adoptEnded(fresh, true);
      const s = await newState(fresh, fresh.status === "recording" ? "recording" : "finished");
      states.set(m.id, s);
      return s;
    });
  }

  function attach(s: State, ws: WebSocket) {
    const prev = s.socket;
    s.socket = ws;
    s.disconnectedAt = null;
    if (prev && prev !== ws) prev.close(CLOSE.CONFLICT, "REPLACED");
    alive.set(ws, true);
    ws.on("pong", () => alive.set(ws, true));
    ws.on("error", (e) => console.warn("[meeting-audio] socket error", e.message));
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        if (s.pendingFrames >= MAX_PENDING_FRAMES) {
          // disk is behind: un-acked frames are resent after the reconnect
          ws.close(1013, "TRY_AGAIN_LATER");
          return;
        }
        const buf = toBuffer(data);
        s.pendingFrames += 1;
        void run(s, () => onFrame(s, ws, buf).finally(() => void (s.pendingFrames -= 1)));
        return;
      }
      const m = /^finish(?::(-?\d+))?$/.exec(data.toString().trim());
      if (m) void run(s, () => onFinishText(s, ws, m[1] !== undefined ? Number(m[1]) : null));
    });
    ws.on("close", () => {
      if (s.socket !== ws) return; // replaced by a newer socket
      s.socket = null;
      s.disconnectedAt = ms();
      if (s.mode === "recording") publishStatus(s, "recording");
      else if (s.lateDirty) void run(s, () => assembleAndQueue(s));
    });

    send(ws, {
      type: "hello",
      nextSeq: s.highestStored + 1,
      mode: s.mode,
      lastSeq: s.mode === "finished" ? s.lastSeq : null,
      remainingSec: s.mode === "recording" ? remainingSec(s) : null,
    });
    if (s.mode === "finished") {
      void run(s, () => sendEnded(s, ws));
      return;
    }
    publishStatus(s, "recording");
    checkLimit(s);
    // one timer per meeting: a reconnect or replaced socket reuses it; after a restart the first attach starts it
    ensureInterimTimer(s.id);
    if (!s.live && !s.liveOpening && s.sttLive) {
      s.liveOpening = true; // set now so a fast reconnect does not queue a second open
      void run(s, async () => void (await openLive(s)));
    }
  }

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on("error", () => {});
    if (destroyed) return void socket.destroy();
    authenticate(req)
      .catch((e): Reject => {
        console.error("[meeting-audio] connect failed", e);
        return { code: 1011, reason: "INTERNAL" };
      })
      .then((r) => {
        if (socket.destroyed || destroyed) return;
        wss.handleUpgrade(req, socket, head, (ws) => {
          if ("code" in r) ws.close(r.code, r.reason);
          else attach(r, ws);
        });
      });
  }

  // ── timers ──────────────────────────────────────────────────────────────────────────────

  const ticker = setInterval(() => {
    const t = ms();
    for (const s of states.values()) {
      if (s.mode === "finished") {
        if (s.lateDirty && s.retryAt !== null && t >= s.retryAt) {
          s.retryAt = null; // set again by a failure
          void run(s, () => assembleAndQueue(s));
        }
        continue;
      }
      if (s.ending) continue;
      if (s.socket) checkLimit(s);
      const grace = s.limits.lostDeviceSec * 1000;
      // an offline browser keeps recording up to its limit, so the lost-device clock starts no earlier than that
      const lostFrom = Math.max(s.disconnectedAt ?? 0, s.startedAt + s.limitSec * 1000);
      const lost = !s.socket && s.disconnectedAt !== null && t - lostFrom >= grace;
      const noFinish = s.stopAt !== null && t - s.stopAt >= grace;
      if (lost || noFinish) {
        s.ending = true; // keep the next tick from queueing it again
        void run(s, () => finish(s, s.highestStored, lost));
      }
    }
  }, deps.tickMs ?? 1000);
  ticker.unref?.();

  const pinger = setInterval(() => {
    for (const ws of wss.clients) {
      if (alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      try {
        ws.ping();
      } catch {
        // closing
      }
    }
  }, PING_MS);
  pinger.unref?.();

  /**
   * Restart recovery. Meetings left `recording` with no endedAt: their lost-device clock starts now. Meetings
   * whose finish was stored (endedAt + lastSeq) but not assembled, and `failed` ones whose assembly kept failing:
   * re-assembled from disk with the **stored** lastSeq (chunks past it are not part of the recording) and
   * queued, through the same per-meeting queue and retry backoff as a live finish. An ended recording with no
   * chunks on disk becomes `failed` (ASSEMBLY_RETRY_ERROR, so it frees its slot and still takes late chunks).
   */
  /** finish() was stored (endedAt + lastSeq) or assembly kept failing: the recording is over, whatever the status says. */
  const isEndedRow = (m: Meeting) =>
    (m.status === "recording" && m.endedAt !== null && m.lastSeq !== null) ||
    (m.status === "failed" && m.error === ASSEMBLY_RETRY_ERROR);

  /** Finished state with the stored lastSeq; `assemble` queues a re-assembly on the per-meeting queue. */
  async function adoptEnded(m: Meeting, assembleIt: boolean): Promise<State> {
    const s = await newState(m, "finished");
    s.lostTail = m.hasGaps;
    states.set(m.id, s);
    if (assembleIt && s.highestStored >= 0) {
      s.lateDirty = true;
      void run(s, () => assembleAndQueue(s));
    }
    return s;
  }

  async function recover() {
    const rows = await db
      .select()
      .from(meeting)
      .where(and(
        eq(meeting.source, "live"),
        isNull(meeting.deletedAt),
        or(eq(meeting.status, "recording"), and(eq(meeting.status, "failed"), eq(meeting.error, ASSEMBLY_RETRY_ERROR))),
      ));
    for (const m of rows) {
      if (states.has(m.id)) continue;
      if (!isEndedRow(m)) {
        states.set(m.id, await newState(m, "recording"));
        continue;
      }
      const s = await adoptEnded(m, false);
      if (s.highestStored < 0) {
        console.warn(`[meeting-audio] ${m.id} ended recording has no chunks on disk`);
        const r = await db
          .update(meeting)
          .set({ status: "failed", error: ASSEMBLY_RETRY_ERROR })
          .where(and(eq(meeting.id, m.id), eq(meeting.status, "recording")))
          .returning({ id: meeting.id });
        if (r.length) publishStatus(s, "failed", 0, ASSEMBLY_RETRY_ERROR);
        continue;
      }
      s.lateDirty = true;
      void run(s, () => assembleAndQueue(s));
    }

    // I-2: finished live meetings whose chunks changed after audio.wav was written (a late chunk acked, then a
    // crash before the re-assembly) — signal: chunk folder newer than audio.wav, or the stored lastSeq past it
    const later = await db
      .select()
      .from(meeting)
      .where(and(
        eq(meeting.source, "live"),
        isNull(meeting.deletedAt),
        inArray(meeting.status, ["queued", "transcribing", "diarizing", "reporting", "done"]),
      ));
    for (const m of later) {
      if (states.has(m.id) || !(await audioStale(m.id, m.lastSeq, m.durationMs))) continue;
      console.log(`[meeting-audio] ${m.id} chunks changed after the last assembly: re-assembling`);
      await adoptEnded(m, true);
    }
  }

  // The DB may not be up yet at boot (ECONNREFUSED): retry with backoff until it works or we shut down.
  void (async () => {
    for (let delay = deps.dbRetryMs ?? 2_000; !destroyed; delay = Math.min(delay * 2, 30_000)) {
      try {
        await withLock(recover);
        return;
      } catch (e) {
        console.error(`[meeting-audio] recovery failed; retry in ${delay / 1000}s`, (e as Error).message ?? e);
        await new Promise<void>((r) => setTimeout(r, delay).unref?.());
      }
    }
  })();

  // ── public ──────────────────────────────────────────────────────────────────────────────

  async function extend(u: SessionUser, meetingId: string): Promise<{ limitSec: number }> {
    const { meeting: m, access } = await getMeetingAccess(db, u, meetingId);
    if (access !== "manage") throw new AppError("FORBIDDEN", "회의를 수정할 권한이 없습니다");
    if (m.source !== "live" || (m.status !== "ready" && m.status !== "recording")) {
      throw new AppError("VALIDATION", "녹음 중인 회의만 연장할 수 있습니다");
    }
    const s = states.get(meetingId);
    if (s && (s.stopAt !== null || s.mode !== "recording")) {
      throw new AppError("MEETING_LIMIT", "녹음 시간이 이미 끝났습니다");
    }
    const limits = await limitsFor();
    const cur = s?.limitSec ?? m.limitSec;
    const next = Math.min(cur + limits.extendSec, limits.hardCapSec);
    if (next <= cur) throw new AppError("MEETING_LIMIT", "더 이상 연장할 수 없습니다");
    await db.update(meeting).set({ limitSec: next }).where(eq(meeting.id, meetingId));
    if (s) {
      s.limitSec = next;
      if (remainingSec(s) > s.limits.warnSec) {
        s.warned = false;
        s.sentLimit = new WeakSet();
      }
      publishStatus(s, "recording");
    }
    return { limitSec: next };
  }

  function statusEvent(m: Meeting): MeetingEvent {
    const s = states.get(m.id);
    const e: MeetingEvent = { type: "status", status: m.status, progress: m.progress, sttLive: m.sttLiveAvailable, mapId: m.mapId };
    if (m.error) e.error = m.error;
    if (m.status === "recording") {
      e.deviceConnected = !!s?.socket;
      if (s) e.remainingSec = remainingSec(s);
    }
    return e;
  }

  async function destroy() {
    destroyed = true;
    for (const id of states.keys()) stopInterimTimer(id);
    clearInterval(ticker);
    clearInterval(pinger);
    for (const ws of wss.clients) ws.close(1001, "SHUTDOWN");
    // pending chunk writes finish; live sessions are dropped (recordings stay `recording`)
    await withTimeout(Promise.all([...states.values()].map((s) => s.queue)), DESTROY_WAIT_MS);
    for (const s of states.values()) {
      const live = s.live;
      s.live = null;
      s.ending = true;
      live?.end().catch(() => {});
    }
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
  }

  return { handleUpgrade, extend, statusEvent, refreshHotwords, destroy };
}
