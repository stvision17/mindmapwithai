import type { MeetingStatus } from "./service";

/** One transcript line as sent to the browser. */
export type SegmentDto = {
  id: string;
  kind: "live" | "final";
  seq: number;
  startMs: number;
  endMs: number;
  text: string;
  speaker: number | null;
};

/** Report shape is owned by the AI task; events only carry it through. */
export type MeetingReport = Record<string, unknown>;

export type MeetingEvent =
  | { type: "partial"; text: string; startMs: number }
  | { type: "final"; segments: SegmentDto[] }
  | {
      type: "status";
      status: MeetingStatus;
      progress: number;
      sttLive: boolean;
      remainingSec?: number;
      /** false while a recording meeting has no audio socket ("녹음 기기 연결 끊김"). */
      deviceConnected?: boolean;
      /** e.g. "녹음 파일을 합치지 못했어요 — 다시 시도하는 중" while audio assembly is being retried. */
      error?: string;
    }
  | { type: "warn"; remainingSec: number }
  | { type: "interim"; report: MeetingReport };

type Listener = (e: MeetingEvent) => void;

declare global {
  var __meetingEventListeners: Map<string, Set<Listener>> | undefined;
}

/** Shared by the custom server (tsx) and Next's bundled route handlers via globalThis. */
const registry = () => (globalThis.__meetingEventListeners ??= new Map());

export function publish(meetingId: string, e: MeetingEvent): void {
  const set = registry().get(meetingId);
  if (!set) return;
  for (const cb of [...set]) {
    try {
      cb(e);
    } catch (err) {
      console.error("[meetings] event listener failed", err);
    }
  }
}

export function subscribe(meetingId: string, cb: Listener): () => void {
  const map = registry();
  let set = map.get(meetingId);
  if (!set) map.set(meetingId, (set = new Set()));
  set.add(cb);
  return () => {
    set.delete(cb);
    if (!set.size && map.get(meetingId) === set) map.delete(meetingId);
  };
}

export const meetingEvents = { publish, subscribe };
export type MeetingEvents = typeof meetingEvents;
