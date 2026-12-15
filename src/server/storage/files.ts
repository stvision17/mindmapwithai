import { and, desc, eq, sql } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { project, storedFile } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { can, getMapAccess } from "@/server/authz/permissions";
import { getMeetingAccess } from "@/server/meetings/service";
import { getSetting } from "@/server/services/settings";
import { localOpen, localPut, localRemove, newRef } from "./local";

/** Stored files (spec 2026-12-15-external-storage 4.1): records here, bytes in a driver (phase 1: `local` only). */

export type FileKind = (typeof storedFile.$inferSelect)["kind"];
export type StoredFileDto = { id: string; name: string; size: number; kind: FileKind; createdAt: string };

/** Per-project limit for material originals, minutes and attachments (recordings and node images don't count). */
export const STORAGE_QUOTA_KEY = "storage.projectQuotaBytes";
export const STORAGE_QUOTA_DEFAULT = 1_073_741_824;
export const STORAGE_QUOTA_MIN = 100 * 1024 * 1024;
export const STORAGE_QUOTA_MAX = 100 * 1_073_741_824;
export const isStorageQuota = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= STORAGE_QUOTA_MIN && n <= STORAGE_QUOTA_MAX;
// phase 1 wording: "…하거나 자기 저장소를 연결하세요" joins in phase 2, when there is one to connect
export const QUOTA_FULL_MESSAGE = "저장 공간이 가득 찼어요 — 관리자에게 늘려 달라고 하세요";
const NOT_FOUND_MESSAGE = "파일을 찾을 수 없어요";

const toDto = (r: typeof storedFile.$inferSelect): StoredFileDto => ({
  id: r.id,
  name: r.name,
  size: r.size,
  kind: r.kind,
  createdAt: r.createdAt.toISOString(),
});

export async function projectQuota(db: DB): Promise<number> {
  const v = await getSetting<unknown>(db, STORAGE_QUOTA_KEY, STORAGE_QUOTA_DEFAULT);
  // the admin form checks the range; any stored positive integer is honored
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : STORAGE_QUOTA_DEFAULT;
}

export async function projectUsage(db: Pick<DB, "select">, projectId: string): Promise<number> {
  const [{ used }] = await db
    .select({ used: sql<number>`coalesce(sum(${storedFile.size}), 0)`.mapWith(Number) })
    .from(storedFile)
    // an attachment no node uses (marked by the sweep, removed 30 days later) no longer counts
    .where(and(eq(storedFile.projectId, projectId), sql`not (${storedFile.kind} = 'attachment' and ${storedFile.orphanSince} is not null)`));
  return used;
}

/**
 * Stores the bytes and records them. The project row is locked while the quota is checked, so parallel saves can't
 * pass it together. The bytes are written first; a failed insert removes them again.
 */
export async function saveFile(
  db: DB,
  input: { projectId: string; kind: FileKind; meetingId?: string; mapId?: string; name: string; bytes: Uint8Array; uploadedBy: string | null },
): Promise<StoredFileDto> {
  const quota = await projectQuota(db);
  const ref = newRef(input.projectId);
  let written = false;
  try {
    const row = await db.transaction(async (tx) => {
      const [p] = await tx.select({ id: project.id }).from(project).where(eq(project.id, input.projectId)).limit(1).for("update");
      if (!p) throw new AppError("NOT_FOUND", "프로젝트를 찾을 수 없습니다");
      if ((await projectUsage(tx, input.projectId)) + input.bytes.length > quota) throw new AppError("VALIDATION", QUOTA_FULL_MESSAGE);
      await localPut(ref, input.bytes);
      written = true;
      const [r] = await tx
        .insert(storedFile)
        .values({
          projectId: input.projectId,
          kind: input.kind,
          meetingId: input.meetingId ?? null,
          mapId: input.mapId ?? null,
          name: input.name,
          size: input.bytes.length,
          driver: "local",
          ref,
          uploadedBy: input.uploadedBy,
        })
        .returning();
      return r;
    });
    return toDto(row);
  } catch (e) {
    if (written) await localRemove(ref).catch((err) => console.warn(`[storage] ${ref} not removed`, (err as Error).message));
    throw e;
  }
}

/** The file row if the user may see it: its meeting (view) or its map (view); NOT_FOUND otherwise. */
export async function fileFor(db: DB, u: SessionUser, fileId: string): Promise<typeof storedFile.$inferSelect> {
  const [r] = await db.select().from(storedFile).where(eq(storedFile.id, fileId)).limit(1);
  if (!r) throw new AppError("NOT_FOUND", NOT_FOUND_MESSAGE);
  if (r.meetingId) {
    await getMeetingAccess(db, u, r.meetingId).catch(() => {
      throw new AppError("NOT_FOUND", NOT_FOUND_MESSAGE);
    });
  } else if (r.mapId) {
    if (!can(await getMapAccess(db, u.id, r.mapId), "view")) throw new AppError("NOT_FOUND", NOT_FOUND_MESSAGE);
  } else {
    throw new AppError("NOT_FOUND", NOT_FOUND_MESSAGE);
  }
  return r;
}

export async function openFile(db: DB, u: SessionUser, fileId: string): Promise<{ name: string; size: number; kind: FileKind; stream: ReadableStream<Uint8Array> }> {
  const r = await fileFor(db, u, fileId);
  const stream = await localOpen(r.ref);
  if (!stream) throw new AppError("NOT_FOUND", NOT_FOUND_MESSAGE);
  return { name: r.name, size: r.size, kind: r.kind, stream };
}

/** Drops the row, then the bytes; a failed byte removal is only logged (the row is what counts). */
export async function removeFile(db: DB, fileId: string): Promise<void> {
  const [r] = await db.delete(storedFile).where(eq(storedFile.id, fileId)).returning({ ref: storedFile.ref });
  if (r) await localRemove(r.ref).catch((e) => console.warn(`[storage] ${r.ref} not removed`, (e as Error).message));
}

export async function removeFilesWhere(db: DB, where: { meetingId: string } | { mapId: string }): Promise<void> {
  const cond = "meetingId" in where ? eq(storedFile.meetingId, where.meetingId) : eq(storedFile.mapId, where.mapId);
  const rows = await db.delete(storedFile).where(and(cond)).returning({ ref: storedFile.ref });
  for (const r of rows) await localRemove(r.ref).catch((e) => console.warn(`[storage] ${r.ref} not removed`, (e as Error).message));
}

/** A meeting's stored files of one kind, newest first. */
export async function listFiles(db: DB, meetingId: string, kind: FileKind): Promise<StoredFileDto[]> {
  const rows = await db
    .select()
    .from(storedFile)
    .where(and(eq(storedFile.meetingId, meetingId), eq(storedFile.kind, kind)))
    .orderBy(desc(storedFile.createdAt), desc(storedFile.id));
  return rows.map(toDto);
}

/**
 * DELETE /api/files/{id}: only saved minutes, by manage access to their meeting. Materials are deleted through the
 * material route; attachments are removed by the orphan sweep (a node may still be brought back by undo).
 */
export async function deleteStoredFile(db: DB, u: SessionUser, fileId: string): Promise<void> {
  const r = await fileFor(db, u, fileId);
  if (r.kind !== "minutes" || !r.meetingId) throw new AppError("VALIDATION", "이 파일은 여기서 지울 수 없어요");
  const { access } = await getMeetingAccess(db, u, r.meetingId);
  if (access !== "manage") throw new AppError("FORBIDDEN", "회의록을 지울 권한이 없어요");
  await removeFile(db, fileId);
}
