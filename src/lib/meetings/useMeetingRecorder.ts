"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { KEEP_SCREEN_ON, createBrowserRecorder, type Recorder, type RecorderSnapshot, type RecorderState } from "./recorder";

const IDLE: RecorderSnapshot = {
  state: "idle",
  elapsedSec: 0,
  remainingSec: null,
  warning: false,
  pendingChunks: 0,
  error: null,
  notice: null,
  wakeLock: false,
};
const noop = () => () => {};

export interface MeetingRecorderApi {
  state: RecorderState;
  elapsedSec: number;
  pendingChunks: number;
  start(): Promise<void>;
  finish(): Promise<void>;
  error: string | null;
  /** Non-fatal warning to show (chunks only in memory, microphone stalled). */
  notice: string | null;
  /** Seconds left before the recording limit (server time online, local timer offline). */
  remainingSec: number | null;
  /** At or below the warning threshold. */
  warning: boolean;
  /** "화면을 켜두세요" while recording, else null. */
  hint: string | null;
  wakeLock: boolean;
  /** Sends chunks left from an earlier session (the "보내지 못한 녹음" banner); finishes a finished meeting. */
  resend(): Promise<void>;
  /** POST /extend and move the recorder's limit. Throws the server message on failure. */
  extend(): Promise<void>;
  /** Feed SSE `status.remainingSec` here (Task 8's events hook). */
  syncRemaining(sec: number): void;
}

/**
 * Meeting recorder for a meeting page (flag-gated pages only; it reads no env). One recorder per
 * mounted meeting id; unmounting disposes it (chunks stay in IndexedDB for the next visit).
 */
export function useMeetingRecorder(meetingId: string): MeetingRecorderApi {
  const [rec, setRec] = useState<Recorder | null>(null);
  const recRef = useRef<Recorder | null>(null);

  useEffect(() => {
    const r = createBrowserRecorder(meetingId);
    recRef.current = r;
    setRec(r);
    return () => {
      r.dispose();
      if (recRef.current === r) recRef.current = null;
    };
  }, [meetingId]);

  const snap = useSyncExternalStore(
    rec ? rec.subscribe : noop,
    () => (rec ? rec.getSnapshot() : IDLE),
    () => IDLE,
  );

  const start = useCallback(async () => recRef.current?.start(), []);
  const finish = useCallback(async () => recRef.current?.finish(), []);
  const resend = useCallback(async () => recRef.current?.resend(), []);
  const syncRemaining = useCallback((sec: number) => recRef.current?.setRemaining(sec), []);
  const extend = useCallback(async () => {
    const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/extend`, { method: "POST" });
    const body = (await res.json().catch(() => null)) as { limitSec?: number; message?: string } | null;
    if (!res.ok || typeof body?.limitSec !== "number") throw new Error(body?.message ?? "연장하지 못했어요");
    recRef.current?.setLimit(body.limitSec);
  }, [meetingId]);

  return {
    state: snap.state,
    elapsedSec: snap.elapsedSec,
    pendingChunks: snap.pendingChunks,
    error: snap.error,
    notice: snap.notice,
    remainingSec: snap.remainingSec,
    warning: snap.warning,
    wakeLock: snap.wakeLock,
    hint: snap.state === "recording" || snap.state === "reconnecting" ? KEEP_SCREEN_ON : null,
    start,
    finish,
    resend,
    extend,
    syncRemaining,
  };
}
