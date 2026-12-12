import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import * as Y from "yjs";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { map, meeting } from "@/server/db/schema";
import { can, canCreateMapInProject, getMapAccess } from "@/server/authz/permissions";
import { getProjectRole } from "@/server/services/projects";
import { MAX_OUTLINE_CHARS } from "@/server/ai/service";
import { AppError } from "@/server/errors";
import { meetingOutline } from "./outline";

/** 음성회의로 전환: a meeting started on an existing map (spec 2026-12-11-meeting-existing-map). */
export const ADOPT_TAKEN = "이미 회의 맵이에요";
export const ADOPT_TOO_BIG = "맵이 너무 커서 회의로 다듬을 수 없어요";
/** Below this many stored bytes a map's outline can't reach MAX_OUTLINE_CHARS, so it isn't decoded for the list. */
const DECODE_ABOVE_BYTES = 20_000;

function tooBig(ydoc: Uint8Array | null): boolean {
  if (!ydoc) return false;
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, ydoc);
    return meetingOutline(doc).length > MAX_OUTLINE_CHARS;
  } finally {
    doc.destroy();
  }
}

async function takenIds(db: DB, mapIds: string[]): Promise<Set<string>> {
  if (!mapIds.length) return new Set();
  const rows = await db
    .select({ mapId: meeting.mapId })
    .from(meeting)
    .where(and(inArray(meeting.mapId, mapIds), isNull(meeting.deletedAt)));
  return new Set(rows.map((r) => r.mapId!));
}

/**
 * The project's maps, newest first, for someone who may start meetings there (project owner/editor or admin: they can
 * edit every map of it; anyone else gets []). `reason` says why one can't take a meeting (null = it can).
 */
export async function adoptableMaps(db: DB, u: SessionUser, projectId: string): Promise<{ id: string; title: string; reason: string | null }[]> {
  if (!canCreateMapInProject(u.role === "admin", await getProjectRole(db, u.id, projectId))) return [];
  const editable = await db
    .select({ id: map.id, title: map.title, bytes: sql<number>`coalesce(octet_length(${map.ydoc}), 0)` })
    .from(map)
    .where(and(eq(map.projectId, projectId), isNull(map.deletedAt)))
    .orderBy(desc(map.updatedAt));
  const taken = await takenIds(db, editable.map((r) => r.id));
  const out: { id: string; title: string; reason: string | null }[] = [];
  for (const r of editable) {
    let reason: string | null = taken.has(r.id) ? ADOPT_TAKEN : null;
    if (!reason && Number(r.bytes) > DECODE_ABOVE_BYTES) {
      const [m] = await db.select({ ydoc: map.ydoc }).from(map).where(eq(map.id, r.id)).limit(1);
      if (tooBig(m?.ydoc ?? null)) reason = ADOPT_TOO_BIG;
    }
    out.push({ id: r.id, title: r.title, reason });
  }
  return out;
}

/** Throws unless the user may start a meeting of `projectId` on `mapId` (the unique index settles races). */
export async function checkAdoptable(db: DB, u: SessionUser, projectId: string, mapId: string): Promise<void> {
  const forbidden = () => new AppError("FORBIDDEN", "이 맵으로 회의를 시작할 수 없어요");
  if (typeof mapId !== "string" || !mapId) throw new AppError("VALIDATION", "잘못된 요청입니다");
  const [m] = await db.select({ projectId: map.projectId, deletedAt: map.deletedAt, ydoc: map.ydoc }).from(map).where(eq(map.id, mapId)).limit(1);
  if (!m || m.deletedAt || m.projectId !== projectId) throw forbidden();
  if (!can(await getMapAccess(db, u.id, mapId), "edit")) throw forbidden();
  if ((await takenIds(db, [mapId])).size) throw new AppError("CONFLICT", ADOPT_TAKEN);
  if (tooBig(m.ydoc)) throw new AppError("CONFLICT", ADOPT_TOO_BIG);
}
