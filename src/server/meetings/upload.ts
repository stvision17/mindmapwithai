import fs from "node:fs/promises";
import path from "node:path";
import { and, eq, inArray, isNotNull, isNull, ne } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { map, meeting } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { requireFeature } from "@/server/authz/features";
import { getRuntime } from "@/server/runtime";
import { publish } from "./events";
import {
  assembleUpload, clearUpload, convertToWav, isMeetingId, MAX_CONVERTS, meetingDir, meetingRoot, probeAudio, readUploadMeta,
  removeMeetingFiles, sameUpload, storeUploadPart, UPLOAD_FORMAT_MESSAGE, uploadBytes, uploadExtension, uploadParts,
  uploadTouchedAt, wavDurationMs, withConvertSlot, withUploadLock,
} from "./files";
import { getMeetingAccess, meetingSettings, monthlyLimitReached, type Meeting } from "./service";
import { tooLargeMessage, tooLongMessage } from "@/lib/meetings/limits";

/** One browser part is 5 MB; the server allows 64 KB more (the body is raw bytes, no multipart overhead). */
export const UPLOAD_PART_BYTES = 5 * 1024 * 1024;
export const UPLOAD_PART_MAX_BYTES = UPLOAD_PART_BYTES + 64 * 1024;

export { MAX_CONVERTS };

declare global {
  var __meetingUploadCompleting: Set<string> | undefined;
}
/**
 * Meetings being completed right now (a second complete would convert the same files twice). On globalThis:
 * the routes (Next bundle) and the sweeper (server.ts graph) must see the same set.
 */
const completing = (globalThis.__meetingUploadCompleting ??= new Set<string>());

/** Upload parts nobody touched for this long are deleted (the meeting goes back to `ready`). */
export const UPLOAD_ABANDON_MS = 24 * 60 * 60_000;

/** Unfinished uploads of one user, all meetings together, may hold at most this many × uploadMaxBytes. */
export const USER_UPLOADING_FACTOR = 2;
export const USER_UPLOADING_MESSAGE = "올리다 만 파일이 너무 많아요 — 다른 업로드를 끝내거나 지운 뒤 다시 시도해 주세요";

/** Bytes this user's other unfinished uploads hold on disk (meetings in `uploading`, parts sent by `userId`). */
async function otherUploadingBytes(db: DB, userId: string, exceptId: string): Promise<number> {
  const rows = await db
    .select({ id: meeting.id })
    .from(meeting)
    .where(and(eq(meeting.status, "uploading"), isNull(meeting.deletedAt), ne(meeting.id, exceptId)));
  let total = 0;
  for (const r of rows) {
    const meta = await readUploadMeta(r.id).catch(() => null);
    if (meta?.uploader === userId) total += await uploadBytes(r.id).catch(() => 0);
  }
  return total;
}

/** Identifies the file being uploaded: part and resume requests carry it so parts of two files never mix. */
export type UploadQuery = { total: number; name: string; size: number; lastModified: number };

async function manageUpload(db: DB, u: SessionUser, id: string): Promise<Meeting> {
  const { meeting: m, access } = await getMeetingAccess(db, u, id);
  if (access !== "manage") throw new AppError("FORBIDDEN", "업로드할 권한이 없습니다");
  if (m.source !== "upload") throw new AppError("VALIDATION", "파일을 올릴 수 없는 회의입니다");
  // the creator's `meeting` bundle (no creator: the uploader, as the monthly limit check does)
  await requireFeature(db, m.createdBy ?? u.id, "meeting");
  return m;
}

const takesParts = (m: Meeting) => m.status === "ready" || m.status === "uploading";
const notTakingParts = () => new AppError("CONFLICT", "이미 처리 중이거나 끝난 회의예요");
const bad = () => new AppError("VALIDATION", "잘못된 요청입니다");

/** At most ceil(max / part) parts + 1 spare. */
const maxParts = (uploadMaxBytes: number) => Math.ceil(uploadMaxBytes / UPLOAD_PART_BYTES) + 1;

function checkQuery(q: UploadQuery, uploadMaxBytes: number): string {
  const ext = uploadExtension(q.name);
  if (!ext) throw new AppError("VALIDATION", UPLOAD_FORMAT_MESSAGE);
  if (!Number.isInteger(q.total) || q.total < 1 || q.total > maxParts(uploadMaxBytes)) throw bad();
  if (!Number.isInteger(q.size) || q.size < 1 || !Number.isInteger(q.lastModified) || q.lastModified < 0) throw bad();
  if (q.size > uploadMaxBytes) throw new AppError("TOO_LARGE", tooLargeMessage(uploadMaxBytes));
  return ext;
}

/** Parts already stored for this same file (resume); empty when the stored parts belong to another file. */
export async function listUploadParts(db: DB, u: SessionUser, id: string, q: UploadQuery): Promise<{ received: number[] }> {
  const m = await manageUpload(db, u, id);
  const ext = checkQuery(q, (await meetingSettings(db)).uploadMaxBytes);
  if (!takesParts(m)) return { received: [] };
  const meta = await readUploadMeta(id);
  if (!meta || !sameUpload(meta, { ext, total: q.total, size: q.size, name: q.name, lastModified: q.lastModified })) {
    return { received: [] };
  }
  return { received: (await uploadParts(id)).map((p) => p.index) };
}

/**
 * Stores one part of the recording file. `body` is streamed to disk. `declaredBytes` is the request's
 * Content-Length: Next's proxy layer silently truncates bodies over its buffer limit, so a body that does not
 * match the declared length is never stored. A part of another file (size / name / lastModified differ from
 * the stored ones) discards the old parts first.
 */
export async function putUploadPart(
  db: DB,
  u: SessionUser,
  id: string,
  q: UploadQuery & { index: number },
  body: ReadableStream<Uint8Array> | null,
  declaredBytes: number | null,
): Promise<void> {
  const m = await manageUpload(db, u, id);
  const { uploadMaxBytes } = await meetingSettings(db);
  const ext = checkQuery(q, uploadMaxBytes);
  if (!Number.isInteger(q.index) || q.index < 0 || q.index >= q.total) throw bad();
  if (declaredBytes === null || !Number.isInteger(declaredBytes) || declaredBytes < 0 || !body) {
    throw new AppError("VALIDATION", "조각 크기를 알 수 없어요");
  }
  if (declaredBytes > UPLOAD_PART_MAX_BYTES) throw new AppError("VALIDATION", "조각이 너무 커요");
  if (!takesParts(m) || completing.has(id)) throw notTakingParts();
  const mine = await uploadParts(id).then((ps) => ps.filter((p) => p.index !== q.index).reduce((a, p) => a + p.size, 0));
  if ((await otherUploadingBytes(db, u.id, id)) + mine + declaredBytes > USER_UPLOADING_FACTOR * uploadMaxBytes) {
    throw new AppError("TOO_LARGE", USER_UPLOADING_MESSAGE);
  }
  if (m.status === "ready") {
    await db.update(meeting).set({ status: "uploading", error: null }).where(and(eq(meeting.id, id), eq(meeting.status, "ready")));
  }
  await storeUploadPart(
    id,
    q.index,
    { ext, total: q.total, size: q.size, name: q.name, lastModified: q.lastModified, uploader: u.id },
    body,
    { expectedBytes: declaredBytes, maxPartBytes: UPLOAD_PART_MAX_BYTES, maxTotalBytes: uploadMaxBytes },
  );
}

/** A rejected file: drop the parts and let the user pick another one. */
async function reject(db: DB, id: string, e: AppError): Promise<never> {
  await clearUpload(id).catch(() => {});
  await db.update(meeting).set({ status: "ready" }).where(and(eq(meeting.id, id), eq(meeting.status, "uploading")));
  throw e;
}

/**
 * Assembles the parts, converts to audio.wav and queues the meeting. Only a file the tools clearly reject
 * (no audio, wrong container, unreadable, too long, over the monthly limit) is deleted and the meeting goes
 * back to `ready`; a missing tool, timeout or full disk throws and keeps the parts, so completing can be retried.
 * The length that counts is measured on the converted WAV, never read from the container header, and the
 * conversion stops one second past the limit.
 */
export async function completeUpload(db: DB, u: SessionUser, id: string): Promise<{ durationMs: number }> {
  const m = await manageUpload(db, u, id);
  if (!takesParts(m)) throw notTakingParts();
  if (completing.has(id)) throw new AppError("CONFLICT", "이미 처리하고 있어요");
  completing.add(id);
  let tmp: string | null = null;
  try {
    const meta = await readUploadMeta(id);
    if (!meta) throw new AppError("VALIDATION", "올라온 파일이 없어요");
    const stored = await uploadParts(id);
    if (stored.reduce((a, p) => a + p.size, 0) !== meta.size) {
      throw new AppError("VALIDATION", "아직 올라오지 않은 조각이 있어요");
    }
    const s = await meetingSettings(db);
    const limitMs = s.uploadMaxMinutes * 60_000;
    const dir = meetingDir(id);
    const out = path.join(dir, `audio.${Date.now()}.tmp`);
    tmp = out;
    // at most MAX_CONVERTS assemble / probe / convert runs in the whole process; the others wait their turn
    const rejected = await withConvertSlot(async (): Promise<AppError | null> => {
      const source = await assembleUpload(id, meta.total, meta.ext);
      const probe = await probeAudio(source, meta.ext);
      if (!probe.hasAudio) return new AppError("VALIDATION", "음성이 없는 파일이에요");
      try {
        await convertToWav(source, out, { ext: meta.ext, maxSec: s.uploadMaxMinutes * 60 + 1 });
      } catch (e) {
        if (e instanceof AppError && e.code === "VALIDATION") return e;
        throw e;
      }
      return null;
    });
    if (rejected) return await reject(db, id, rejected);
    const durationMs = await wavDurationMs(out);
    if (durationMs <= 0) return await reject(db, id, new AppError("VALIDATION", "음성이 없는 파일이에요"));
    if (durationMs > limitMs) return await reject(db, id, new AppError("VALIDATION", tooLongMessage(s.uploadMaxMinutes)));
    const minutes = Math.ceil(durationMs / 60_000);
    if (await monthlyLimitReached(db, m.createdBy ?? u.id, new Date(), minutes)) {
      return await reject(db, id, new AppError("MEETING_LIMIT", "이번 달 회의록 시간을 모두 사용했어요"));
    }

    await fs.rename(tmp, path.join(dir, "audio.wav"));
    tmp = null;
    const done = await db
      .update(meeting)
      .set({ status: "queued", progress: 0, error: null, durationMs })
      .where(and(eq(meeting.id, id), inArray(meeting.status, ["ready", "uploading"])))
      .returning({ id: meeting.id });
    if (!done.length) throw notTakingParts();
    await clearUpload(id).catch((e) => console.warn(`[meeting-upload] ${id} parts not removed`, (e as Error).message));
    publish(id, { type: "status", status: "queued", progress: 0, sttLive: false, mapId: m.mapId });
    getRuntime().onRecordingFinished?.(id);
    return { durationMs };
  } finally {
    if (tmp) await fs.rm(tmp, { force: true }).catch(() => {});
    completing.delete(id);
  }
}

/**
 * Deletes upload parts nobody touched for UPLOAD_ABANDON_MS (the meeting goes back to `ready`), and the folders
 * of deleted meetings whose files could not be removed at delete time. Runs from the meeting queue's
 * maintenance timer (server.ts graph); shares the upload lock and the `completing` set with the routes.
 */
export async function sweepAbandonedUploads(
  db: DB,
  o: { now?: number; maxAgeMs?: number } = {},
): Promise<void> {
  const now = o.now ?? Date.now();
  const maxAge = o.maxAgeMs ?? UPLOAD_ABANDON_MS;
  const rows = await db
    .select({ id: meeting.id })
    .from(meeting)
    .where(and(eq(meeting.source, "upload"), inArray(meeting.status, ["ready", "uploading"]), isNull(meeting.deletedAt)));
  for (const r of rows) {
    await withUploadLock(r.id, async () => {
      if (completing.has(r.id)) return;
      const touched = await uploadTouchedAt(r.id);
      if (touched === null || now - touched < maxAge) return;
      await clearUpload(r.id);
      await db.update(meeting).set({ status: "ready" }).where(and(eq(meeting.id, r.id), eq(meeting.status, "uploading")));
      console.log(`[meeting-upload] ${r.id} abandoned upload parts removed`);
    }).catch((e) => console.warn(`[meeting-upload] ${r.id} sweep failed`, (e as Error).message));
  }

  let dirs: string[] = [];
  try {
    dirs = (await fs.readdir(meetingRoot())).filter(isMeetingId);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  // only folders whose meeting row says deleted: a folder with no row at all is left alone (wrong DB, restore…);
  // a meeting hidden with its map (same deletedAt: still in the trash) keeps its files for the restore
  const deleted: { id: string }[] = [];
  for (let i = 0; i < dirs.length; i += 500) {
    deleted.push(...(await db
      .select({ id: meeting.id })
      .from(meeting)
      .leftJoin(map, and(eq(map.id, meeting.mapId), eq(map.deletedAt, meeting.deletedAt)))
      .where(and(inArray(meeting.id, dirs.slice(i, i + 500)), isNotNull(meeting.deletedAt), isNull(map.id)))));
  }
  for (const d of deleted) {
    await removeMeetingFiles(d.id).catch((e) => console.warn(`[meetings] ${d.id} files not removed yet`, (e as Error).message));
  }
}
