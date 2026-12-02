import type { MeetingStatus } from "./service";
import type { CompletionState, MeetingReport } from "./types";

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

export type { MeetingReport } from "./types";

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
      /** The meeting mind map (meeting.mapId); null until it is created (or when it could not be). */
      mapId: string | null;
      /** A passing notice that does not change the status, e.g. AI_SPENT_NOTE when an interim report was skipped. */
      note?: string;
    }
  | { type: "warn"; remainingSec: number }
  | { type: "interim"; report: MeetingReport }
  | { type: "mapMode"; mapMode: "auto" | "manual" }
  /** The map completion (맵 완성) finished or failed: the banner's new state. */
  | { type: "completion"; completion: CompletionState }
  /** Last event of a stream whose viewer lost access (events route only, never published). */
  | { type: "gone" };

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
