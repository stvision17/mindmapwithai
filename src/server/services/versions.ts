import { and, desc, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { map, mapVersion, meetingReport, user } from "@/server/db/schema";
import { publish } from "@/server/meetings/events";
import { AppError } from "@/server/errors";
import { can, getMapAccess, type Action } from "@/server/authz/permissions";
import { getRuntime, type CollabHandle } from "@/server/runtime";
import { recordMapEdited } from "@/server/services/maps";

/** Version row without the (large) snapshot bytes. */
export type VersionRow = Omit<typeof mapVersion.$inferSelect, "snapshot">;

export const AUTO_VERSION_LABEL = "자동 저장";
export const PRE_RESTORE_LABEL = "복원 전 자동 저장";

const { snapshot: _omitSnapshot, ...versionColumns } = getTableColumns(mapVersion);
void _omitSnapshot;

async function requireAccess(db: DB, userId: string, mapId: string, action: Action): Promise<void> {
  const access = await getMapAccess(db, userId, mapId);
  if (!access) throw new AppError("NOT_FOUND", "맵을 찾을 수 없습니다");
  if (!can(access, action)) throw new AppError("FORBIDDEN", "권한이 없습니다");
}

function validLabel(label: unknown): string | null {
  if (label === undefined || label === null) return null;
  if (typeof label !== "string") throw new AppError("VALIDATION", "잘못된 버전 이름입니다");
  const l = label.replace(/\s+/g, " ").trim();
  if (l.length > 100) throw new AppError("VALIDATION", "버전 이름은 100자 이하입니다");
  return l || null;
}

/** Current map content: the live in-memory document when open, else the stored state. */
export async function currentState(db: DB, collab: CollabHandle | null, mapId: string): Promise<Uint8Array | null> {
  const live = collab?.getLiveState(mapId);
  if (live) return live;
  const [m] = await db.select({ ydoc: map.ydoc }).from(map).where(eq(map.id, mapId)).limit(1);
  return m?.ydoc ?? null;
}

/** Raw insert without permission checks (realtime auto-versions, pre-restore snapshots). */
export async function insertVersion(
  db: DB,
  v: { mapId: string; createdBy: string | null; label: string | null; snapshot: Uint8Array },
): Promise<VersionRow> {
  const [row] = await db
    .insert(mapVersion)
    .values({ mapId: v.mapId, createdBy: v.createdBy, label: v.label, snapshot: Buffer.from(v.snapshot) })
    .returning(versionColumns);
  return row;
}

/** Saves the map's current content as a version. Requires edit access. */
export async function createVersion(db: DB, mapId: string, userId: string, label?: string): Promise<VersionRow> {
  const l = validLabel(label);
  await requireAccess(db, userId, mapId, "edit");
  const snapshot = await currentState(db, getRuntime().collab, mapId);
  if (!snapshot) throw new AppError("NOT_FOUND", "맵 내용이 없습니다");
  return insertVersion(db, { mapId, createdBy: userId, label: l, snapshot });
}

/** Versions of a map, newest first (no snapshot bytes). Requires view access. */
export async function listVersions(db: DB, userId: string, mapId: string): Promise<VersionRow[]> {
  await requireAccess(db, userId, mapId, "view");
  return db
    .select(versionColumns)
    .from(mapVersion)
    .where(eq(mapVersion.mapId, mapId))
    .orderBy(desc(mapVersion.createdAt), desc(mapVersion.id));
}

/**
 * Restores a version: the current content is kept as a '복원 전 자동 저장' version, then the
 * live document is replaced for every connected client and persisted. Requires edit access.
 */
export async function restoreVersion(db: DB, collab: CollabHandle, userId: string, versionId: string): Promise<void> {
  const [v] = await db
    .select({ mapId: mapVersion.mapId, snapshot: mapVersion.snapshot })
    .from(mapVersion)
    .where(eq(mapVersion.id, versionId))
    .limit(1);
  if (!v) throw new AppError("NOT_FOUND", "버전을 찾을 수 없습니다");
  await requireAccess(db, userId, v.mapId, "edit");

  const current = await currentState(db, collab, v.mapId);
  if (current) await insertVersion(db, { mapId: v.mapId, createdBy: userId, label: PRE_RESTORE_LABEL, snapshot: current });
  await collab.replaceDocument(v.mapId, new Uint8Array(v.snapshot));
  await recordMapEdited(db, v.mapId, userId, new Date());
  await markCompletionRestored(db, versionId).catch((e) => console.error(`[versions] ${versionId} map completion undo not recorded`, e));
}

/**
 * A restore of a meeting map completion's 「맵 완성 전 (자동 저장)」 version, from anywhere (the banner or the map's
 * version list: final review Minor 8), marks that completion `undone` and publishes it, so the banner stops offering
 * 되돌리기.
 */
async function markCompletionRestored(db: DB, versionId: string): Promise<void> {
  const rows = await db
    .update(meetingReport)
    .set({ completion: sql`${meetingReport.completion} || '{"undone":true}'::jsonb` })
    .where(and(sql`${meetingReport.completion}->>'state' = 'done'`, sql`${meetingReport.completion}->>'versionId' = ${versionId}`))
    .returning({ meetingId: meetingReport.meetingId, completion: meetingReport.completion });
  for (const r of rows) if (r.completion) publish(r.meetingId, { type: "completion", completion: r.completion });
}

/** `listVersions` plus the creator's nickname (null when the account is gone or it was automatic). */
export async function listVersionsWithAuthors(
  db: DB,
  userId: string,
  mapId: string,
): Promise<(VersionRow & { nickname: string | null })[]> {
  const rows = await listVersions(db, userId, mapId);
  const ids = [...new Set(rows.map((r) => r.createdBy).filter((x): x is string => !!x))];
  const names = new Map<string, string>();
  if (ids.length) {
    for (const u of await db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, ids))) names.set(u.id, u.name);
  }
  return rows.map((r) => ({ ...r, nickname: r.createdBy ? (names.get(r.createdBy) ?? null) : null }));
}
