"use client";

import { openChunkQueue } from "./chunk-queue";

export const DISCARD_CONFIRM =
  "이 기기에 남은 녹음을 지울까요? 아직 서버로 보내지 못한 부분이라, 지우면 회의 녹음에서 그만큼 빠지고 되돌릴 수 없어요.";

/**
 * 「버리기」 on the "보내지 못한 녹음" banner: deletes this device's un-acked chunks of a meeting, including
 * chunks the server dropped (`drop`, `conflict`) that would otherwise keep the banner up forever. Takes the same
 * per-meeting Web Lock as the recorder (`mindmap-rec-<id>`), so it never clears under a tab that is sending.
 * Resolves false when another tab holds the lock.
 */
export async function discardPending(meetingId: string): Promise<boolean> {
  const clear = async () => {
    const q = await openChunkQueue();
    try {
      await q.clear(meetingId);
    } finally {
      q.close?.();
    }
  };
  if (typeof navigator === "undefined" || !navigator.locks) {
    await clear();
    return true;
  }
  return navigator.locks.request(`mindmap-rec-${meetingId}`, { ifAvailable: true }, async (lock) => {
    if (!lock) return false;
    await clear();
    return true;
  });
}

/** Meeting ids with chunks left in this browser (empty when IndexedDB is not available). */
export async function pendingMeetingIds(): Promise<string[]> {
  try {
    const q = await openChunkQueue();
    try {
      return await q.meetingsWithPending();
    } finally {
      q.close?.();
    }
  } catch {
    return [];
  }
}
