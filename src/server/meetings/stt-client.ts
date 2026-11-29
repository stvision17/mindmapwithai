import WebSocket from "ws";

export type SttSegment = { startMs: number; endMs: number; text: string };
export type SttJobRequest = {
  audioPath: string;
  maxSpeakers?: number | null;
  hotwords: string[];
  model: "large-v3-turbo" | "large-v3";
};
export type SttJobStatus = {
  state: "queued" | "transcribing" | "diarizing" | "done" | "failed";
  progress: number;
  error?: string;
  segments?: (SttSegment & { speaker: number })[];
  speakers?: number;
};

export interface LiveStt {
  send(pcm: Buffer): void;
  /** Flushes the tail as a last final and resolves once the session has closed. */
  end(): Promise<void>;
  onPartial(cb: (text: string, startMs: number) => void): void;
  onFinal(cb: (segs: SttSegment[]) => void): void;
  /** Fires once; `err` is set for every close that was not the answer to `end()` (e.g. 1011 decode failure). */
  onClose(cb: (err?: Error) => void): void;
}

export interface SttClient {
  health(): Promise<boolean>;
  /** Asks the service to load the live model now (POST /warm; it answers at once and loads in the background). */
  warm?(): Promise<void>;
  openLive(hotwords: string[]): Promise<LiveStt>;
  startJob(j: SttJobRequest): Promise<string>;
  getJob(id: string): Promise<SttJobStatus>;
}

/** A non-2xx answer from the STT service; `status` 404 on `/jobs/{id}` means the job is gone (service restarted). */
export class SttHttpError extends Error {
  readonly status: number;
  constructor(status: number, p: string) {
    super(`STT ${p} → ${status}`);
    this.status = status;
    this.name = "SttHttpError";
  }
}

export const DEFAULT_STT_URL = "http://127.0.0.1:9095";
const HEALTH_TIMEOUT_MS = 2_000;
const OPEN_TIMEOUT_MS = 5_000;
const END_TIMEOUT_MS = 20_000;
const HTTP_TIMEOUT_MS = 10_000;

/** Listener lists shared by the real and the fake live session. */
function liveCallbacks() {
  const partial: ((t: string, s: number) => void)[] = [];
  const final: ((s: SttSegment[]) => void)[] = [];
  const close: ((e?: Error) => void)[] = [];
  let closed = false;
  const safe = <A extends unknown[]>(fns: ((...a: A) => void)[], ...a: A) => {
    for (const f of fns) {
      try {
        f(...a);
      } catch (e) {
        console.error("[stt] live callback failed", e);
      }
    }
  };
  return {
    onPartial: (cb: (t: string, s: number) => void) => void partial.push(cb),
    onFinal: (cb: (s: SttSegment[]) => void) => void final.push(cb),
    onClose: (cb: (e?: Error) => void) => void close.push(cb),
    partial: (t: string, s: number) => safe(partial, t, s),
    final: (s: SttSegment[]) => safe(final, s),
    close: (e?: Error) => {
      if (closed) return;
      closed = true;
      safe(close, e);
    },
    get closed() {
      return closed;
    },
  };
}

/**
 * Client for the local STT service (stt/stt_service/app.py). Never calls an external service.
 * Sends `X-STT-Key: <key>` (default env STT_SECRET) on every HTTP request and on the /live upgrade,
 * and never an Origin header (the service refuses requests that carry one).
 */
export function createSttClient(baseUrl: string = DEFAULT_STT_URL, opts: { key?: string } = {}): SttClient {
  const base = baseUrl.replace(/\/+$/, "");
  const key = opts.key ?? process.env.STT_SECRET ?? "";
  const keyHeaders = (): Record<string, string> => (key ? { "X-STT-Key": key } : {});
  const wsBase = base.replace(/^http/, "ws");

  async function http<T>(p: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${base}${p}`, {
      ...init,
      headers: { ...(init?.headers as Record<string, string> | undefined), ...keyHeaders() },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (!res.ok) throw new SttHttpError(res.status, p);
    return (await res.json()) as T;
  }

  return {
    async health() {
      try {
        const res = await fetch(`${base}/health`, { headers: keyHeaders(), signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
        if (!res.ok) return false;
        const b = (await res.json()) as { ok?: unknown };
        return b.ok === true;
      } catch {
        return false;
      }
    },

    async warm() {
      const res = await fetch(`${base}/warm`, { method: "POST", headers: keyHeaders(), signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
      if (!res.ok) throw new SttHttpError(res.status, "/warm");
    },

    openLive(hotwords) {
      const q = hotwords.length ? `?hotwords=${encodeURIComponent(hotwords.join(","))}` : "";
      // no `origin` option: ws then sends no Origin header
      const ws = new WebSocket(`${wsBase}/live${q}`, { headers: keyHeaders() });
      const cbs = liveCallbacks();
      let ending = false;
      let endResolve: (() => void) | null = null;
      const ended = new Promise<void>((r) => (endResolve = r));

      ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        try {
          const m = JSON.parse(data.toString()) as { type?: string; text?: unknown; startMs?: unknown; segments?: unknown };
          if (m.type === "partial" && typeof m.text === "string") cbs.partial(m.text, Number(m.startMs) || 0);
          else if (m.type === "final" && Array.isArray(m.segments)) {
            cbs.final(
              (m.segments as SttSegment[])
                .filter((s) => s && typeof s.text === "string")
                .map((s) => ({ startMs: Number(s.startMs) || 0, endMs: Number(s.endMs) || 0, text: s.text })),
            );
          }
        } catch {
          // ignore malformed frames
        }
      });
      ws.on("close", (code, reason) => {
        endResolve?.();
        cbs.close(ending && code === 1000 ? undefined : new Error(`live STT closed ${code} ${reason.toString()}`.trim()));
      });

      const live: LiveStt = {
        send(pcm) {
          if (ws.readyState === WebSocket.OPEN && !ending) ws.send(pcm);
        },
        async end() {
          if (cbs.closed) return;
          ending = true;
          try {
            ws.send("end");
          } catch {
            ws.terminate();
          }
          const t = setTimeout(() => ws.terminate(), END_TIMEOUT_MS);
          await ended;
          clearTimeout(t);
        },
        onPartial: cbs.onPartial,
        onFinal: cbs.onFinal,
        onClose: cbs.onClose,
      };

      return new Promise<LiveStt>((resolve, reject) => {
        const t = setTimeout(() => {
          ws.terminate();
          reject(new Error("live STT open timed out"));
        }, OPEN_TIMEOUT_MS);
        ws.once("open", () => {
          clearTimeout(t);
          resolve(live);
        });
        ws.on("error", (e) => {
          clearTimeout(t);
          reject(e); // no-op once resolved; the close handler reports later failures
        });
      });
    },

    async startJob(j) {
      const r = await http<{ jobId: string }>("/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(j),
      });
      return r.jobId;
    },

    getJob(id) {
      return http<SttJobStatus>(`/jobs/${encodeURIComponent(id)}`);
    },
  };
}

export interface FakeSttOptions {
  /** health() result and whether openLive succeeds (default true). */
  healthy?: boolean;
}

/**
 * STT_FAKE=1: no GPU, no network. Live: each full second of audio becomes a final "테스트 문장 n"
 * (a partial first); end() flushes a shorter tail the same way. Jobs finish instantly with 2 speakers.
 */
export function createFakeSttClient(opts: FakeSttOptions = {}): SttClient {
  const healthy = opts.healthy ?? true;
  const jobs = new Map<string, SttJobRequest>();
  let nextJob = 0;
  return {
    async health() {
      return healthy;
    },
    async warm() {
      if (!healthy) throw new Error("fake STT is down");
    },
    async openLive() {
      if (!healthy) throw new Error("fake STT is down");
      const cbs = liveCallbacks();
      let pending = 0;
      let n = 0;
      let ended = false;
      const emit = () => {
        const start = n * 1000;
        n += 1;
        const seg = { startMs: start, endMs: n * 1000, text: `테스트 문장 ${n}` };
        cbs.partial(seg.text, seg.startMs);
        cbs.final([seg]);
      };
      return {
        send(pcm) {
          if (ended || cbs.closed) return;
          pending += pcm.length;
          // emit asynchronously, like the real service
          setImmediate(() => {
            while (pending >= 32_000) {
              pending -= 32_000;
              emit();
            }
          });
        },
        async end() {
          if (cbs.closed) return;
          ended = true;
          await new Promise((r) => setImmediate(r));
          await new Promise((r) => setImmediate(r));
          if (pending > 0) {
            pending = 0;
            emit();
          }
          cbs.close();
        },
        onPartial: cbs.onPartial,
        onFinal: cbs.onFinal,
        onClose: cbs.onClose,
      };
    },
    async startJob(j) {
      const id = `fake-${++nextJob}`;
      jobs.set(id, j);
      return id;
    },
    async getJob(id) {
      if (!jobs.has(id)) throw new SttHttpError(404, `/jobs/${id}`);
      return {
        state: "done",
        progress: 100,
        speakers: 2,
        segments: [
          { startMs: 0, endMs: 1000, text: "테스트 문장 1", speaker: 0 },
          { startMs: 1000, endMs: 2000, text: "테스트 문장 2", speaker: 1 },
        ],
      };
    },
  };
}

/** STT_FAKE=1 → fake client, otherwise the local service at STT_URL. */
export function sttClientFromEnv(): SttClient {
  return process.env.STT_FAKE === "1" ? createFakeSttClient() : createSttClient(process.env.STT_URL || DEFAULT_STT_URL);
}
