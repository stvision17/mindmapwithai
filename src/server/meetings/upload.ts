import fs from "node:fs/promises";
import path from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { meeting } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { publish } from "./events";
import {
  assembleUpload, clearUpload, convertToWav, meetingDir, probeAudio, readUploadMeta, storeUploadPart,
  UPLOAD_FORMAT_MESSAGE, uploadExtension, uploadParts,
} from "./files";
import { getMeetingAccess, meetingSettings, monthlyMinutesUsed, type Meeting } from "./service";

/** One browser part is 5 MB; the server allows 64 KB more (the body is raw bytes, no multipart overhead). */
export const UPLOAD_PART_BYTES = 5 * 1024 * 1024;
export const UPLOAD_PART_MAX_BYTES = UPLOAD_PART_BYTES + 64 * 1024;
const MAX_PARTS = 20_000;

/** Meetings being completed right now (a second complete would convert the same files twice). */
const completing = new Set<string>();

async function manageUpload(db: DB, u: SessionUser, id: string): Promise<Meeting> {
  const { meeting: m, access } = await getMeetingAccess(db, u, id);
  if (access !== "manage") throw new AppError("FORBIDDEN", "업로드할 권한이 없습니다");
  if (m.source !== "upload") throw new AppError("VALIDATION", "파일을 올릴 수 없는 회의입니다");
  return m;
}

const takesParts = (m: Meeting) => m.status === "ready" || m.status === "uploading";
const notTakingParts = () => new AppError("CONFLICT", "이미 처리 중이거나 끝난 회의예요");

/** Parts already stored (resume); the browser skips these. */
export async function listUploadParts(db: DB, u: SessionUser, id: string): Promise<{ received: number[] }> {
  const m = await manageUpload(db, u, id);
  if (!takesParts(m)) return { received: [] };
  return { received: (await uploadParts(id)).map((p) => p.index) };
}

/**
 * Stores one part of the recording file. `body` is streamed to disk. `declaredBytes` is the request's
 * Content-Length: Next's proxy layer silently truncates bodies over its buffer limit, so a body that does not
 * match the declared length is never stored.
 */
export async function putUploadPart(
  db: DB,
  u: SessionUser,
  id: string,
  q: { index: number; total: number; name: string },
  body: ReadableStream<Uint8Array> | null,
  declaredBytes: number | null,
): Promise<void> {
  const m = await manageUpload(db, u, id);
  const ext = uploadExtension(q.name);
  if (!ext) throw new AppError("VALIDATION", UPLOAD_FORMAT_MESSAGE);
  if (!Number.isInteger(q.total) || q.total < 1 || q.total > MAX_PARTS) throw new AppError("VALIDATION", "잘못된 요청입니다");
  if (!Number.isInteger(q.index) || q.index < 0 || q.index >= q.total) throw new AppError("VALIDATION", "잘못된 요청입니다");
  if (declaredBytes === null || !Number.isInteger(declaredBytes) || declaredBytes < 0 || !body) {
    throw new AppError("VALIDATION", "조각 크기를 알 수 없어요");
  }
  if (declaredBytes > UPLOAD_PART_MAX_BYTES) throw new AppError("VALIDATION", "조각이 너무 커요");
  if (!takesParts(m)) throw notTakingParts();
  const { uploadMaxBytes } = await meetingSettings(db);
  if (m.status === "ready") {
    await db.update(meeting).set({ status: "uploading", error: null }).where(and(eq(meeting.id, id), eq(meeting.status, "ready")));
  }
  await storeUploadPart(id, q.index, { ext, total: q.total }, body, {
    expectedBytes: declaredBytes,
    maxPartBytes: UPLOAD_PART_MAX_BYTES,
    maxTotalBytes: uploadMaxBytes,
  });
}

/** A rejected file: drop the parts and let the user pick another one. */
async function reject(db: DB, id: string, e: AppError): Promise<never> {
  await clearUpload(id).catch(() => {});
  await db.update(meeting).set({ status: "ready" }).where(and(eq(meeting.id, id), eq(meeting.status, "uploading")));
  throw e;
}

/**
 * Assembles the parts, checks audio / length / monthly minutes, converts to audio.wav and queues the meeting.
 * A rejected file (no audio, too long, over the monthly limit, unreadable) is deleted and the meeting goes
 * back to `ready`.
 */
export async function completeUpload(db: DB, u: SessionUser, id: string): Promise<{ durationMs: number }> {
  const m = await manageUpload(db, u, id);
  if (!takesParts(m)) throw notTakingParts();
  if (completing.has(id)) throw new AppError("CONFLICT", "이미 처리하고 있어요");
  completing.add(id);
  try {
    const meta = await readUploadMeta(id);
    if (!meta) throw new AppError("VALIDATION", "올라온 파일이 없어요");
    const source = await assembleUpload(id, meta.total, meta.ext);

    const probe = await probeAudio(source);
    if (!probe.hasAudio) return await reject(db, id, new AppError("VALIDATION", "음성이 없는 파일이에요"));
    const s = await meetingSettings(db);
    if (probe.durationMs > s.uploadMaxMinutes * 60_000) {
      return await reject(db, id, new AppError("VALIDATION", "3시간이 넘는 파일은 올릴 수 없어요"));
    }
    const minutes = Math.ceil(probe.durationMs / 60_000);
    if ((await monthlyMinutesUsed(db, m.createdBy ?? u.id, new Date())) + minutes > s.monthlyMinutesPerUser) {
      return await reject(db, id, new AppError("MEETING_LIMIT", "이번 달 회의록 시간을 모두 사용했어요"));
    }

    const dir = meetingDir(id);
    const out = path.join(dir, "audio.wav");
    const tmp = path.join(dir, `audio.${Date.now()}.tmp`);
    try {
      await convertToWav(source, tmp);
      await fs.rename(tmp, out);
    } catch (e) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      if (e instanceof AppError && e.code === "VALIDATION") return await reject(db, id, e);
      throw e;
    }
    const done = await db
      .update(meeting)
      .set({ status: "queued", progress: 0, error: null, durationMs: probe.durationMs })
      .where(and(eq(meeting.id, id), inArray(meeting.status, ["ready", "uploading"])))
      .returning({ id: meeting.id });
    if (!done.length) throw notTakingParts();
    await clearUpload(id).catch((e) => console.warn(`[meeting-upload] ${id} parts not removed`, (e as Error).message));
    publish(id, { type: "status", status: "queued", progress: 0, sttLive: false });
    getRuntime().onRecordingFinished?.(id);
    return { durationMs: probe.durationMs };
  } finally {
    completing.delete(id);
  }
}
