/**
 * Browser meeting recorder: microphone → 1 s PCM16 chunks → IndexedDB queue → `/meeting-audio` socket.
 *
 * Protocol (binding: .superpowers/sdd/2026-11-28-phase2a-meeting-minutes/task-4-protocol-notes.md,
 * server side src/server/meetings/audio-socket.ts):
 * - Capture starts only after the first `hello` (a 4429 refusal arrives as a close right after the upgrade).
 * - Seqs start at max(local max + 1, hello.nextSeq, token.nextSeq) and count seconds from there.
 * - Every chunk is put in the queue before it is sent; only its own `ack` deletes it. `stop: ended` deletes
 *   nothing. `drop` keeps the chunk but it is never sent again in this session.
 * - At most WINDOW frames are in flight (the server closes 1013 past 120 waiting); no reply in 10 s → resent.
 * - finish: capture stopped and flushed, every chunk acked (dropped ones aside) → `finish:<n>`; resent on
 *   every reconnect (and every 30 s) until `stop: ended`. Chunks acked after `ended` → one more `finish:<n>`.
 * - Limits: the server's remaining time (hello, `limit`, SSE via setRemaining) moves a local deadline; the
 *   deadline also runs offline and stops capture at the limit.
 */
import type { ChunkQueue } from "./chunk-queue";
import { openChunkQueue } from "./chunk-queue";
import { downsampleToPcm16 } from "./pcm";
import { FEATURE_OFF_MESSAGES } from "@/lib/features";

/** 1 s of PCM16LE 16 kHz mono. */
export const CHUNK_BYTES = 32_000;
/** Frames sent and not yet acked/dropped, per socket. */
export const WINDOW = 32;
const RESEND_MS = 10_000;
/** `ended` can take ~25 s (live STT flush) — resend `finish` on the same socket only after this. */
const FINISH_RESEND_MS = 30_000;
const BACKOFF_MS = [1000, 2000, 4000, 8000];
const TICK_MS = 1000;
const OPEN = 1;

export const DROP_ERROR = "일부 녹음을 보내지 못했어요";
export const KEEP_SCREEN_ON = "화면을 켜두세요";
export const OTHER_TAB_ERROR = "다른 탭에서 녹음 중이에요";
export const QUEUE_ERROR = "이 브라우저에 녹음을 저장할 수 없어요 (개인정보 보호 모드나 저장 공간을 확인해 주세요)";
/** Chunks only in memory (IndexedDB write failed): sent normally, but lost if the page closes before the ack. */
export const STORE_NOTICE = "이 기기에 녹음을 저장하지 못하고 있어요. 전송이 끝날 때까지 페이지를 닫지 마세요";
export const STALL_NOTICE = "마이크 소리가 들어오지 않아요. 마이크 연결과 화면 상태를 확인해 주세요";
/** No chunk for this long while capturing → STALL_NOTICE (and one resume()). */
const STALL_MS = 5_000;

export type RecorderState = "idle" | "recording" | "reconnecting" | "finishing" | "stopped";

export interface TokenInfo {
  token: string;
  limitSec: number;
  warnSec: number;
  startedAt: string | null;
  nextSeq: number;
}

/** A refused `/audio-token` request (HTTP status); network failures are plain errors and are retried. */
export class TokenError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The part of the browser WebSocket the recorder uses. */
export interface SocketLike {
  readyState: number;
  binaryType: string;
  send(data: ArrayBuffer | string): void;
  close(code?: number, reason?: string): void;
  onopen: ((e: unknown) => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: ((e: { code: number; reason: string }) => void) | null;
  onerror: ((e: unknown) => void) | null;
}

export interface CaptureHandle {
  /** Stops the microphone; the last partial chunk is delivered through onChunk before this resolves. */
  stop(): Promise<void>;
  /** Resumes a suspended AudioContext (stall watchdog). */
  resume?(): Promise<void>;
}

export interface WakeLockDeps {
  request(): Promise<{ release(): Promise<void> } | null>;
  /** Calls cb when the page becomes visible again (a wake lock is released while hidden); returns unsubscribe. */
  onVisible(cb: () => void): () => void;
}

export interface RecorderDeps {
  meetingId: string;
  queue: ChunkQueue | Promise<ChunkQueue>;
  fetchToken(): Promise<TokenInfo>;
  connect(token: string): SocketLike;
  startCapture(onChunk: (pcm: ArrayBuffer) => void): Promise<CaptureHandle>;
  wakeLock?: WakeLockDeps;
  /**
   * Exclusive per-meeting lock (navigator.locks `mindmap-rec-<id>`, ifAvailable): resolves a release
   * function, or null when another tab holds it. Absent: no lock (IndexedDB `add` still never overwrites).
   */
  lock?: (name: string) => Promise<(() => void) | null>;
  /** navigator.storage.persist(), best effort; called once. */
  persist?: () => void;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (h: unknown) => void;
}

export interface RecorderSnapshot {
  state: RecorderState;
  elapsedSec: number;
  /** Seconds left before the limit; null before the first connect. */
  remainingSec: number | null;
  /** Remaining time is at or below warnSec. */
  warning: boolean;
  pendingChunks: number;
  error: string | null;
  /** Non-fatal warning (chunks only in memory, microphone stalled); null when all is well. */
  notice: string | null;
  /** A screen wake lock is held. */
  wakeLock: boolean;
}

export interface Recorder {
  /** Connects, then starts the microphone (only after the server said hello). */
  start(): Promise<void>;
  /** Stops capture, sends everything, finishes the meeting; resolves once stopped. */
  finish(): Promise<void>;
  /** Uploads pending chunks without recording (after a refresh/crash); a finished meeting gets `finish:<n>`. */
  resend(): Promise<void>;
  /** Remaining seconds from the server (SSE `status.remainingSec`); ignored while offline. */
  setRemaining(sec: number): void;
  /** New limit after an extend (from `/extend`). */
  setLimit(limitSec: number): void;
  getSnapshot(): RecorderSnapshot;
  subscribe(fn: () => void): () => void;
  dispose(): void;
}

const CLOSE_MESSAGES: Record<string, string> = {
  CONCURRENCY: "지금은 동시에 녹음 중인 회의가 많아요. 잠시 후 다시 시도해 주세요",
  MONTHLY_LIMIT: "이번 달 녹음 시간을 모두 사용했어요",
  REPLACED: "다른 기기(또는 탭)에서 녹음을 이어받았어요",
  NOT_RECORDING: "더 이상 녹음할 수 없는 회의예요. 보내지 못한 녹음은 이 기기에 남아 있어요",
  FORBIDDEN: "녹음할 권한이 없어요",
  // the meeting creator's paid `meeting` bundle is off (4403 at the start of a recording)
  FEATURE_OFF: FEATURE_OFF_MESSAGES.meeting,
  NOT_FOUND: "회의를 찾을 수 없어요",
};

type Mode = "capture" | "upload";

/** Ascending set of seqs (an offline backlog can hold thousands; no re-sort per ack). */
class SortedSeqs {
  private a: number[] = [];
  private at(seq: number): number {
    let lo = 0;
    let hi = this.a.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.a[mid] < seq) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  get size() {
    return this.a.length;
  }
  has(seq: number) {
    const i = this.at(seq);
    return this.a[i] === seq;
  }
  add(seq: number) {
    if (this.a.length && this.a[this.a.length - 1] < seq) return void this.a.push(seq);
    const i = this.at(seq);
    if (this.a[i] !== seq) this.a.splice(i, 0, seq);
  }
  delete(seq: number) {
    const i = this.at(seq);
    if (this.a[i] === seq) this.a.splice(i, 1);
  }
  clear() {
    this.a = [];
  }
  [Symbol.iterator]() {
    return this.a.slice()[Symbol.iterator]();
  }
}

export function createRecorder(deps: RecorderDeps): Recorder {
  const id = deps.meetingId;
  const now = deps.now ?? (() => Date.now());
  const setT = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = deps.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let queue: ChunkQueue | null = null;
  const getQueue = async () => (queue ??= await deps.queue);

  // ── state ──
  let state: RecorderState = "idle";
  let error: string | null = null;
  let mode: Mode = "capture";
  let disposed = false;
  /** A start/resend/finish session is running (connecting, recording, uploading or finishing). */
  let active = false;
  let socket: SocketLike | null = null;
  let ready = false; // socket open and hello received
  let everHello = false;
  let attempt = 0;
  let reconnectTimer: unknown = null;
  let tickTimer: unknown = null;
  let tokenInfo: TokenInfo | null = null;

  let nextSeq = -1; // set at the first hello
  let localMax = -1;
  const pendingSeqs = new SortedSeqs();
  const dropped = new Set<number>();
  const inflight = new Map<number, number>(); // seq → sent at
  /** Chunks whose IndexedDB write failed: sent from here, forgotten on ack (lost if the page closes first). */
  const memChunks = new Map<number, ArrayBuffer>();
  let pumping = false;
  let pumpAgain = false;
  let putChain: Promise<void> = Promise.resolve();

  let capture: CaptureHandle | null = null;
  let capturing = false;
  let stoppingCapture: Promise<void> | null = null;
  let lastChunkAt = 0;
  let stalled = false;
  let resumeTried = false;
  let releaseLock: (() => void) | null = null;
  let persistAsked = false;

  let limitSec = 0;
  let warnSec = 0;
  let deadline: number | null = null;
  let startedAtMs: number | null = null;
  let elapsedSec = 0;

  let finishWanted = false;
  let finishReady = false; // capture stopped and its chunks are in the queue
  let finishSentOn: SocketLike | null = null;
  let finishSentAt = 0;
  let ended = false;
  let endedLastSeq = -1;
  let ackedAfterEnded = false;
  let finalFinishSent = false;

  let wake: { release(): Promise<void> } | null = null;
  let offVisible: (() => void) | null = null;

  let startWaiter: { resolve(): void } | null = null;
  const stopWaiters: (() => void)[] = [];

  const listeners = new Set<() => void>();
  let snap: RecorderSnapshot = makeSnap();

  function makeSnap(): RecorderSnapshot {
    const remainingSec = deadline === null ? null : Math.max(0, Math.ceil((deadline - now()) / 1000));
    return {
      state,
      elapsedSec,
      remainingSec,
      warning: remainingSec !== null && capturing && remainingSec <= warnSec,
      pendingChunks: pendingSeqs.size,
      error,
      notice: memChunks.size ? STORE_NOTICE : stalled ? STALL_NOTICE : null,
      wakeLock: !!wake,
    };
  }

  function emit() {
    snap = makeSnap();
    for (const l of listeners) l();
  }

  const lastSeq = () => Math.max(nextSeq - 1, localMax);

  // ── wake lock ──

  async function acquireWake() {
    if (!deps.wakeLock || wake || !capturing) return;
    try {
      wake = await deps.wakeLock.request();
    } catch {
      wake = null; // denied (battery saver, hidden page): the UI still asks to keep the screen on
    }
    if (!capturing && wake) void releaseWake();
    emit();
  }

  async function releaseWake() {
    const w = wake;
    wake = null;
    offVisible?.();
    offVisible = null;
    await w?.release().catch(() => {});
  }

  // ── timers ──

  function scheduleTick() {
    if (tickTimer !== null) clearT(tickTimer);
    tickTimer = setT(tick, TICK_MS);
  }

  function tick() {
    tickTimer = null;
    if (disposed || state === "stopped") return;
    const t = now();
    if (capturing && startedAtMs !== null) elapsedSec = Math.max(0, Math.floor((t - startedAtMs) / 1000));
    if (capturing && deadline !== null && t >= deadline) void endCapture(true);
    if (capturing && t - lastChunkAt >= STALL_MS) {
      // mic track ended or the AudioContext was suspended (phone screen, other app took the mic)
      stalled = true;
      if (!resumeTried) {
        resumeTried = true;
        void capture?.resume?.().catch(() => {});
      }
    }
    if (ready && socket) {
      for (const [seq, at] of inflight) if (t - at >= RESEND_MS) void sendChunk(socket, seq);
      if (finishSentOn === socket && !ended && t - finishSentAt >= FINISH_RESEND_MS) sendFinish();
    }
    emit();
    scheduleTick();
  }

  // ── connection ──

  const gone = () => disposed || state === "stopped";

  async function connect() {
    if (gone()) return;
    let info: TokenInfo;
    try {
      info = await deps.fetchToken();
    } catch (e) {
      if (gone()) return;
      if (e instanceof TokenError && e.status !== 429 && e.status < 500) return terminal(e.message || "녹음할 수 없어요");
      if (!everHello) return terminal("서버에 연결할 수 없어요. 네트워크를 확인해 주세요");
      return scheduleReconnect();
    }
    if (gone()) return;
    tokenInfo = info;
    const ws = deps.connect(info.token);
    ws.binaryType = "arraybuffer";
    socket = ws;
    ready = false;
    ws.onmessage = (e) => {
      if (socket !== ws || typeof e.data !== "string") return;
      let m: Record<string, unknown>;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      onMessage(ws, m);
    };
    ws.onclose = (e) => {
      if (socket !== ws) return;
      onClose(e.code, e.reason);
    };
    ws.onerror = () => {};
  }

  function scheduleReconnect(delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]) {
    if (disposed || state === "stopped" || reconnectTimer !== null) return;
    attempt += 1;
    reconnectTimer = setT(() => {
      reconnectTimer = null;
      void connect();
    }, delay);
  }

  function onClose(code: number, reason: string) {
    socket = null;
    ready = false;
    inflight.clear();
    if (disposed || state === "stopped") return;
    if (!everHello) {
      // refused at start (4429 …) or never got through: no capture was started
      if (code === 4401 && attempt === 0) return scheduleReconnect(0);
      return terminal(CLOSE_MESSAGES[reason] ?? "녹음을 시작하지 못했어요");
    }
    if (code === 4403 || code === 4404) return terminal(CLOSE_MESSAGES[reason] ?? "녹음할 수 없어요");
    if (code === 4409) return terminal(CLOSE_MESSAGES[reason === "REPLACED" ? "REPLACED" : "NOT_RECORDING"]);
    if (state === "recording") state = "reconnecting";
    emit();
    // 4401: expired token — the next connect fetches a new one (every connect does)
    scheduleReconnect(code === 4401 && attempt === 0 ? 0 : undefined);
  }

  function onMessage(ws: SocketLike, m: Record<string, unknown>) {
    switch (m.type) {
      case "hello":
        return void onHello(ws, m);
      case "ack":
        return void onAck(Number(m.seq));
      case "drop": {
        const seq = Number(m.seq);
        dropped.add(seq);
        inflight.delete(seq);
        error = DROP_ERROR;
        emit();
        void pump();
        return void maybeFinish();
      }
      case "limit":
        if (typeof m.remainingSec === "number") deadline = now() + m.remainingSec * 1000;
        return emit();
      case "stop":
        if (m.reason === "limit") return void endCapture(true);
        if (m.reason === "ended") {
          ended = true;
          if (typeof m.lastSeq === "number") endedLastSeq = Math.max(endedLastSeq, m.lastSeq);
          // ended is not a licence to delete: un-acked chunks are still sent
          void pump();
          return void maybeFinish();
        }
        return;
    }
  }

  async function onHello(ws: SocketLike, m: Record<string, unknown>) {
    let stored: number[] = [];
    try {
      const q = await getQueue();
      if (!everHello) stored = await q.pendingSeqs(id);
    } catch (e) {
      // no local store: never capture; closing lets the server's lost-device path end a started meeting
      console.error("[recorder] IndexedDB", e);
      if (socket === ws) terminal(QUEUE_ERROR);
      return;
    }
    if (socket !== ws) return;
    attempt = 0;
    const serverNext = typeof m.nextSeq === "number" ? m.nextSeq : 0;
    const finished = m.mode === "finished";
    if (!everHello) {
      for (const s of [...stored, ...memChunks.keys()]) {
        pendingSeqs.add(s);
        localMax = Math.max(localMax, s);
      }
      nextSeq = Math.max(nextSeq, localMax + 1, serverNext, tokenInfo?.nextSeq ?? 0);
      limitSec = tokenInfo?.limitSec ?? 0;
      warnSec = tokenInfo?.warnSec ?? 0;
    } else if (!capturing) {
      nextSeq = Math.max(nextSeq, serverNext);
    }
    if (finished && typeof m.lastSeq === "number") endedLastSeq = Math.max(endedLastSeq, m.lastSeq);
    if (!finished && typeof m.remainingSec === "number") {
      deadline = now() + m.remainingSec * 1000;
      startedAtMs ??= now() - (limitSec - m.remainingSec) * 1000;
    }
    ready = true;
    const first = !everHello;
    everHello = true;
    if (first) {
      if (mode === "capture" && !finished && !finishWanted) await beginCapture();
      else {
        if (mode === "capture") error = "이미 끝난 회의예요";
        if (finished || finishWanted) {
          finishWanted = true;
          finishReady = true;
          state = "finishing";
        }
      }
      startWaiter?.resolve();
      startWaiter = null;
    } else if (finished && capturing) {
      // the server ended the meeting meanwhile (lost device): stop and send what we have
      void endCapture(true);
    }
    if (state === "reconnecting") state = "recording";
    emit();
    scheduleTick();
    void pump();
    maybeFinish();
  }

  // ── capture ──

  async function beginCapture() {
    try {
      capture = await deps.startCapture(onChunk);
    } catch (e) {
      console.warn("[recorder] microphone", e);
      return terminal("마이크를 사용할 수 없어요. 브라우저의 마이크 권한을 확인해 주세요");
    }
    if (state === "stopped" || disposed) {
      void capture.stop();
      return;
    }
    capturing = true;
    state = "recording";
    lastChunkAt = now();
    stalled = false;
    resumeTried = false;
    if (deps.wakeLock) {
      offVisible = deps.wakeLock.onVisible(() => {
        // the browser releases a screen wake lock while the page is hidden: take a new one
        const old = wake;
        wake = null;
        void old?.release().catch(() => {});
        void acquireWake();
      });
      void acquireWake();
    }
  }

  function onChunk(pcm: ArrayBuffer) {
    const body = fit(pcm);
    lastChunkAt = now();
    stalled = false;
    resumeTried = false;
    // seqs are assigned in order inside the chain, so a collision can move this chunk (and the next ones) on
    putChain = putChain.then(() => keepChunk(body)).catch((e) => console.error("[recorder] chunk", e));
  }

  /** Stores a chunk under a new seq (never over another tab's row) or, failing that, keeps it in memory. */
  async function keepChunk(body: ArrayBuffer) {
    if (nextSeq < 0) nextSeq = localMax + 1;
    let seq = nextSeq++;
    let stored = false;
    try {
      const q = await getQueue();
      for (let i = 0; i < 5; i++) {
        if (await q.add(id, seq, body)) {
          stored = true;
          break;
        }
        // another tab (no Web Locks) stored this seq: continue after the store's highest
        nextSeq = Math.max(nextSeq, (await q.maxSeq(id)) + 1);
        seq = nextSeq++;
      }
    } catch (e) {
      console.error("[recorder] queue add", e); // quota, closed connection ...
    }
    if (!stored) memChunks.set(seq, body);
    pendingSeqs.add(seq);
    localMax = Math.max(localMax, seq);
    emit();
    void pump();
  }

  /** Stops the microphone (flushing its last chunk into the queue); with `andFinish`, then finishes. */
  function endCapture(andFinish: boolean): Promise<void> {
    if (andFinish && state !== "stopped") {
      finishWanted = true;
      state = "finishing";
      emit();
    }
    stoppingCapture ??= (async () => {
      const c = capture;
      capture = null;
      capturing = false;
      await c?.stop().catch((e) => console.warn("[recorder] stop capture", e));
      await putChain;
      await releaseWake();
      elapsedSec = startedAtMs !== null ? Math.max(0, Math.floor((now() - startedAtMs) / 1000)) : elapsedSec;
    })();
    return stoppingCapture.then(() => {
      if (!finishWanted || state === "stopped") return;
      finishReady = true;
      state = "finishing";
      emit();
      void pump();
      maybeFinish();
    });
  }

  // ── sending ──

  /** Pending and not dropped: still to be acked. */
  const hasOutstanding = () => pendingSeqs.size > dropped.size || [...pendingSeqs].some((s) => !dropped.has(s));

  async function pump() {
    if (pumping) return void (pumpAgain = true);
    pumping = true;
    try {
      do {
        pumpAgain = false;
        const ws = socket;
        if (!ws || !ready) return;
        for (const seq of pendingSeqs) {
          if (inflight.size >= WINDOW) break;
          if (inflight.has(seq) || dropped.has(seq)) continue;
          if (!(await sendChunk(ws, seq))) return;
        }
      } while (pumpAgain);
    } finally {
      pumping = false;
    }
  }

  async function sendChunk(ws: SocketLike, seq: number): Promise<boolean> {
    inflight.set(seq, now());
    let pcm: ArrayBuffer | null;
    try {
      pcm = memChunks.get(seq) ?? (await (await getQueue()).get(id, seq));
    } catch (e) {
      console.warn("[recorder] queue get", e);
      inflight.delete(seq);
      return false;
    }
    if (socket !== ws || !ready || ws.readyState !== OPEN) {
      inflight.delete(seq);
      return false;
    }
    if (!pcm || dropped.has(seq) || !pendingSeqs.has(seq)) {
      inflight.delete(seq);
      if (!pcm) pendingSeqs.delete(seq); // acked meanwhile (another tab)
      return true;
    }
    const frame = new Uint8Array(4 + pcm.byteLength);
    new DataView(frame.buffer).setUint32(0, seq);
    frame.set(new Uint8Array(pcm), 4);
    ws.send(frame.buffer);
    return true;
  }

  async function onAck(seq: number) {
    inflight.delete(seq);
    if (ended) ackedAfterEnded = true;
    if (memChunks.delete(seq)) {
      pendingSeqs.delete(seq);
    } else if (pendingSeqs.has(seq)) {
      pendingSeqs.delete(seq);
      try {
        await (await getQueue()).ack(id, seq);
      } catch (e) {
        console.warn("[recorder] queue ack", e); // stays in IndexedDB; resent next time and acked again
      }
    }
    emit();
    void pump();
    maybeFinish();
  }

  function sendFinish() {
    const ws = socket;
    if (!ws || !ready || ws.readyState !== OPEN) return;
    const n = lastSeq();
    ws.send(n >= 0 ? `finish:${n}` : "finish");
    finishSentOn = ws;
    finishSentAt = now();
  }

  function maybeFinish() {
    if (!ready || !socket || state === "stopped") return;
    if (!finishWanted && mode === "upload" && everHello && !hasOutstanding()) {
      // upload only, meeting still recording: everything is on the server; back to idle (start() resumes)
      return void complete(true);
    }
    if (!finishWanted || !finishReady) return;
    if (hasOutstanding()) return;
    if (!ended) {
      if (finishSentOn !== socket) sendFinish();
      return;
    }
    // late chunks (or a tail the server did not know) after ended re-assemble on one more finish
    if (!finalFinishSent && (ackedAfterEnded || lastSeq() > endedLastSeq)) {
      finalFinishSent = true;
      sendFinish();
    }
    void complete();
  }

  function complete(toIdle = false) {
    // no clear(): acks already deleted every row; anything left (dropped, another tab's) must stay
    const ws = socket;
    stopAll();
    ws?.close(1000, "DONE");
    if (toIdle && !disposed) {
      state = "idle";
      emit();
    }
  }

  // ── stopping ──

  function stopAll() {
    if (state === "stopped") return;
    state = "stopped";
    active = false;
    releaseLock?.();
    releaseLock = null;
    socket = null;
    ready = false;
    if (reconnectTimer !== null) clearT(reconnectTimer);
    reconnectTimer = null;
    if (tickTimer !== null) clearT(tickTimer);
    tickTimer = null;
    if (capturing || capture) void endCapture(false);
    else void releaseWake();
    emit();
    startWaiter?.resolve();
    startWaiter = null;
    for (const w of stopWaiters.splice(0)) w();
  }

  /** Stops for good (no reconnect); local chunks stay in the queue. */
  function terminal(message: string) {
    error = message;
    const ws = socket;
    stopAll();
    if (ws && ws.readyState === OPEN) ws.close(1000, "STOPPED");
  }

  function fit(pcm: ArrayBuffer): ArrayBuffer {
    if (pcm.byteLength === CHUNK_BYTES) return pcm;
    // exactly 1 s per seq: pad the last partial second with silence (never more than one second)
    const out = new Uint8Array(CHUNK_BYTES);
    out.set(new Uint8Array(pcm, 0, Math.min(pcm.byteLength, CHUNK_BYTES)));
    return out.buffer;
  }

  function begin(m: Mode): Promise<void> {
    if (active || disposed) return Promise.resolve();
    active = true;
    const p =
      m === "capture"
        ? new Promise<void>((resolve) => (startWaiter = { resolve }))
        : new Promise<void>((resolve) => stopWaiters.push(resolve));
    void launch(m);
    return p;
  }

  async function launch(m: Mode) {
    // a capture stopped just now may still be flushing its last second: keep it before resetting
    await stoppingCapture?.catch(() => {});
    await putChain;
    if (disposed) return;
    mode = m;
    error = null;
    state = "idle";
    everHello = false;
    attempt = 0;
    ended = false;
    endedLastSeq = -1;
    ackedAfterEnded = false;
    finalFinishSent = false;
    finishSentOn = null;
    finishReady = false;
    finishWanted = m === "upload" ? finishWanted : false;
    stoppingCapture = null;
    dropped.clear();
    inflight.clear();
    pendingSeqs.clear(); // reloaded from the store (+ memory) at the first hello; nextSeq only grows
    emit();
    try {
      await getQueue();
    } catch (e) {
      console.error("[recorder] IndexedDB", e);
      return terminal(QUEUE_ERROR);
    }
    if (deps.lock) {
      const release = await deps.lock(`mindmap-rec-${id}`).catch((e) => {
        console.warn("[recorder] lock", e);
        return () => {}; // locks broken: carry on (add never overwrites)
      });
      if (!release) return terminal(OTHER_TAB_ERROR);
      if (disposed) return release();
      releaseLock = release;
    }
    if (!persistAsked) {
      persistAsked = true;
      try {
        deps.persist?.();
      } catch {
        // best effort
      }
    }
    void connect();
  }

  void getQueue()
    .then((q) => q.pendingSeqs(id))
    .then((seqs) => {
      if (everHello || state !== "idle") return;
      for (const s of seqs) pendingSeqs.add(s);
      emit();
    })
    .catch(() => {});

  return {
    start() {
      if (active && mode === "upload" && !finishWanted) {
        // an upload-only resend is running: let it end, then start recording on a fresh connection
        return new Promise<void>((resolve) => stopWaiters.push(resolve)).then(() => begin("capture"));
      }
      return begin("capture");
    },
    resend: () => begin("upload"),
    async finish() {
      if (state === "stopped") return;
      const stopped = new Promise<void>((r) => stopWaiters.push(r));
      finishWanted = true;
      if (!active) {
        // after a refresh: nothing is capturing; connect, send what is queued and finish
        void begin("upload");
      } else {
        if (capturing || capture) void endCapture(true);
        else {
          finishReady = true;
          state = "finishing";
          emit();
          maybeFinish();
        }
      }
      return stopped;
    },
    setRemaining(sec) {
      if (!ready || !capturing) return; // offline: the local deadline keeps running
      deadline = now() + sec * 1000;
      emit();
    },
    setLimit(next) {
      if (deadline !== null) deadline += (next - limitSec) * 1000;
      limitSec = next;
      emit();
    },
    getSnapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispose() {
      disposed = true;
      const ws = socket;
      stopAll();
      ws?.close(1000, "DISPOSED");
      // a session launching from `stopped` was not settled by stopAll
      releaseLock?.();
      releaseLock = null;
      startWaiter?.resolve();
      startWaiter = null;
      for (const w of stopWaiters.splice(0)) w();
    },
  };
}

// ── browser wiring ─────────────────────────────────────────────────────────────────────────

/** getUserMedia → AudioWorklet (public/worklets/pcm16-worklet.js) → 1 s PCM16 chunks. */
export async function startBrowserCapture(onChunk: (pcm: ArrayBuffer) => void): Promise<CaptureHandle> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
  });
  let ctx: AudioContext | null = null;
  try {
    ctx = new AudioContext();
    await ctx.audioWorklet.addModule("/worklets/pcm16-worklet.js");
    const src = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, "pcm16-chunker", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: "explicit",
    });
    let flushed: (() => void) | null = null;
    node.port.onmessage = (e: MessageEvent<{ pcm?: ArrayBuffer; flushed?: boolean }>) => {
      if (e.data.pcm && e.data.pcm.byteLength) onChunk(e.data.pcm);
      if (e.data.flushed) flushed?.();
    };
    src.connect(node);
    node.connect(ctx.destination); // silent output; keeps the node pulled in every browser
    if (ctx.state === "suspended") await ctx.resume().catch(() => {});
    const audio = ctx;
    return {
      resume: () => audio.resume(),
      async stop() {
        await new Promise<void>((resolve) => {
          flushed = resolve;
          node.port.postMessage("flush");
          setTimeout(resolve, 1000);
        });
        src.disconnect();
        node.disconnect();
        for (const t of stream.getTracks()) t.stop();
        await audio.close().catch(() => {});
      },
    };
  } catch (e) {
    for (const t of stream.getTracks()) t.stop();
    await ctx?.close().catch(() => {});
    throw e;
  }
}

export function browserWakeLock(): WakeLockDeps | undefined {
  if (typeof navigator === "undefined" || !("wakeLock" in navigator)) return undefined;
  return {
    request: async () => {
      if (document.visibilityState !== "visible") return null;
      return navigator.wakeLock.request("screen");
    },
    onVisible(cb) {
      const h = () => document.visibilityState === "visible" && cb();
      document.addEventListener("visibilitychange", h);
      return () => document.removeEventListener("visibilitychange", h);
    },
  };
}

/** Exclusive per-meeting Web Lock held until released; null when another tab holds it. No API → undefined. */
export function browserLock(): RecorderDeps["lock"] {
  if (typeof navigator === "undefined" || !navigator.locks) return undefined;
  return (name) =>
    new Promise<(() => void) | null>((resolve, reject) => {
      navigator.locks
        .request(name, { ifAvailable: true }, (lock) => {
          if (!lock) return resolve(null);
          return new Promise<void>((release) => resolve(() => release()));
        })
        .catch(reject);
    });
}

async function fetchAudioToken(meetingId: string): Promise<TokenInfo> {
  const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/audio-token`, { method: "POST" });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { message?: string } | null;
    throw new TokenError(res.status, body?.message ?? "녹음할 수 없어요");
  }
  return (await res.json()) as TokenInfo;
}

/** The recorder with the real microphone, socket, IndexedDB and wake lock. */
export function createBrowserRecorder(meetingId: string): Recorder {
  return createRecorder({
    meetingId,
    queue: openChunkQueue(),
    fetchToken: () => fetchAudioToken(meetingId),
    connect: (token) => {
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const q = new URLSearchParams({ token, meetingId });
      return new WebSocket(`${proto}//${location.host}/meeting-audio?${q}`) as unknown as SocketLike;
    },
    startCapture: startBrowserCapture,
    wakeLock: browserWakeLock(),
    lock: browserLock(),
    persist: () => void navigator.storage?.persist?.().catch(() => {}),
  });
}

/** Re-exported for the worklet's inline copy check (tests) and callers that resample themselves. */
export { downsampleToPcm16 };
