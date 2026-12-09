/**
 * Pure logic for the meeting pages (no React, no server code): status merging, the queue copy, the transcript
 * reducer and speaker names. Only types come from the server modules.
 */
import type { MeetingEvent, SegmentDto } from "@/server/meetings/events";
import type { MeetingStatus } from "@/server/meetings/service";

export type { SegmentDto, MeetingStatus };
export type StatusEvent = Extract<MeetingEvent, { type: "status" }>;

/** Same text as STT_DOWN_MESSAGE in src/server/meetings/service.ts (a test keeps them equal). */
export const STT_DOWN_TEXT = "음성 인식 PC가 꺼져 있어요";
/** Shown while the live STT is not available (spec §7.7). */
export const STT_LIVE_OFF_TEXT = "실시간 받아쓰기 불가 — 녹음은 계속 저장됩니다";

export type LiveStatus = {
  status: MeetingStatus;
  progress: number;
  sttLive: boolean;
  mapId: string | null;
  deviceConnected?: boolean;
  remainingSec?: number;
  error?: string;
  /** A passing notice (e.g. AI_SPENT_NOTE); kept until the status changes. */
  note?: string;
};

export const IN_QUEUE: readonly MeetingStatus[] = ["queued", "transcribing", "diarizing", "reporting"];

/**
 * Merges a `status` event into what the page shows; never a plain replace. Some publishers send only part of the
 * picture: the meeting-map creation and the AI-spent note carry no `deviceConnected` / `remainingSec` / `error`, so
 * a recording meeting keeps those. Leaving `recording` drops the device and the remaining time. An event without
 * `error` clears it (the queue and the audio socket always send their error), except a note-only event. `mapId`
 * is never lost to a null.
 */
export function mergeStatus(prev: LiveStatus, e: StatusEvent): LiveStatus {
  const recording = e.status === "recording";
  const partial = recording && prev.status === "recording" && e.deviceConnected === undefined;
  const next: LiveStatus = {
    status: e.status,
    progress: e.progress,
    sttLive: e.sttLive,
    mapId: e.mapId ?? prev.mapId,
  };
  if (recording) {
    const device = e.deviceConnected ?? prev.deviceConnected;
    const remaining = e.remainingSec ?? prev.remainingSec;
    if (device !== undefined) next.deviceConnected = device;
    if (remaining !== undefined) next.remainingSec = remaining;
  }
  const error = e.error ?? (partial || e.note ? prev.error : undefined);
  if (error) next.error = error;
  const note = e.note ?? (e.status === prev.status ? prev.note : undefined);
  if (note) next.note = note;
  return next;
}

/** The status copy (Global Constraints), for a meeting that is not recording right now. */
/** Without `progress` (list badges: no live progress) 받아쓰는 중 shows no percent. */
export function statusLabel(s: Pick<LiveStatus, "status" | "error"> & { progress?: number }, source: "live" | "upload" = "live"): string {
  switch (s.status) {
    case "ready":
      return source === "upload" ? "파일을 올려 주세요" : "녹음 전";
    case "recording":
      return "녹음 중";
    case "uploading":
      return "파일 올리는 중";
    case "queued":
      return s.error === STT_DOWN_TEXT ? `대기 중 — ${STT_DOWN_TEXT}` : "대기 중";
    case "transcribing":
      return s.progress === undefined ? "받아쓰는 중" : `받아쓰는 중 ${Math.max(0, Math.min(100, Math.round(s.progress)))}%`;
    case "diarizing":
      return "화자 나누는 중";
    case "reporting":
      return "보고서 작성 중";
    case "done":
      return "완료";
    case "failed":
      return "실패";
  }
}

/** A done meeting queued again (late audio or 「받아쓰기 요청」): the old final transcript stays until the new one. */
export function isRetranscribing(status: MeetingStatus, hasFinal: boolean): boolean {
  return hasFinal && IN_QUEUE.includes(status);
}

/**
 * 「받아쓰기 요청」 (manage access): the STT PC is up and the meeting is done / failed, or the meeting waits in the
 * queue with the STT PC down (a nudge once it is back).
 */
export function canRequestTranscription(status: MeetingStatus, sttUp: boolean | null, error?: string): boolean {
  if (status === "done" || status === "failed") return sttUp === true;
  if (status === "queued") return sttUp === false || error === STT_DOWN_TEXT;
  return false;
}

// ---------------------------------------------------------------- transcript

export type Transcript = { segments: SegmentDto[]; partial: { text: string; startMs: number } | null };

/**
 * Live events into the transcript. Live finals replace by seq (a reconnect may resend) and clear the grey partial.
 * Once the transcript is the final pass's, live events are ignored (the page refetches it on `done`).
 */
export function applyTranscriptEvent(t: Transcript, e: MeetingEvent): Transcript {
  const isFinal = t.segments.some((g) => g.kind === "final");
  if (e.type === "partial") return isFinal ? t : { ...t, partial: { text: e.text, startMs: e.startMs } };
  if (e.type !== "final" || isFinal) return t;
  const bySeq = new Map(t.segments.map((g) => [g.seq, g]));
  for (const g of e.segments) bySeq.set(g.seq, g);
  return { segments: [...bySeq.values()].sort((a, b) => a.seq - b.seq), partial: null };
}

export type AttendeeRef = { id: string; name: string };

/** 「이름」 for a mapped speaker, else 화자n (1-based); null for a line with no speaker. */
export function speakerName(speaker: number | null, speakerMap: Record<string, string>, attendees: AttendeeRef[]): string | null {
  if (speaker === null || speaker === undefined) return null;
  const id = speakerMap[String(speaker)];
  const a = id ? attendees.find((x) => x.id === id) : undefined;
  return a ? a.name : `화자${speaker + 1}`;
}

/** Each speaker of the final transcript with a 3-second sample from their first line. */
export function speakerSamples(segments: SegmentDto[]): { speaker: number; startMs: number; endMs: number }[] {
  const first = new Map<number, SegmentDto>();
  for (const g of segments) {
    if (g.kind !== "final" || g.speaker === null) continue;
    const had = first.get(g.speaker);
    if (!had || g.startMs < had.startMs) first.set(g.speaker, g);
  }
  return [...first.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([speaker, g]) => ({ speaker, startMs: g.startMs, endMs: g.startMs + 3000 }));
}

export function mmss(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
}

// ---------------------------------------------------------------- recorder UI rules

export type RecorderUi = { state: "idle" | "recording" | "reconnecting" | "finishing" | "stopped"; pendingChunks: number; error: string | null };

/** The page must not be left: audio is being captured or sent, or chunks are still waiting on this device. */
export function mustGuardLeave(r: RecorderUi): boolean {
  return r.state === "recording" || r.state === "reconnecting" || r.state === "finishing" || r.pendingChunks > 0;
}

/**
 * The recorder stopped with an error while the server still has the meeting `recording` (the microphone was
 * refused after the socket's hello, another tab, …): offer 「다시 시도」 (start) and 「회의 종료」 (resend, then finish).
 */
export function needsRecovery(meetingStatus: MeetingStatus, r: RecorderUi): boolean {
  return meetingStatus === "recording" && r.state === "stopped" && !!r.error;
}

/**
 * The "보내지 못한 녹음" banner: meetings with chunks left on this device. Hidden while that meeting is recording
 * with a device connected (another tab or device is sending; a resend from here would replace it).
 */
export function pendingBanner(
  pendingIds: string[],
  meetings: { id: string; title: string; status: MeetingStatus; deviceConnected?: boolean }[],
): { id: string; title: string | null }[] {
  const byId = new Map(meetings.map((m) => [m.id, m]));
  return pendingIds.flatMap((id) => {
    const m = byId.get(id);
    if (m && m.status === "recording" && m.deviceConnected) return [];
    return [{ id, title: m?.title ?? null }];
  });
}

/** After an upload error: a lost `complete` answer (CONFLICT, network) is fine if the meeting already moved on. */
export function uploadLanded(status: MeetingStatus): boolean {
  return IN_QUEUE.includes(status) || status === "done";
}

/** What the map pane says while the meeting has no map (Task 7b creates it at the first recording or the final pass). */
export function mapPaneMessage(source: "live" | "upload", status: MeetingStatus): string {
  if (source === "live") {
    if (status === "ready") return "녹음을 시작하면 회의 맵이 만들어져요";
    if (status === "recording") return "회의 맵을 만드는 중이에요…";
    return "회의 맵을 만들지 못했어요";
  }
  if (status === "done" || status === "failed") return "회의 맵을 만들지 못했어요";
  return "받아쓰기가 끝나면 회의 맵이 만들어져요";
}
