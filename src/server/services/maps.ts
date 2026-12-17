import { and, asc, desc, eq, getTableColumns, gte, inArray, isNotNull, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import * as Y from "yjs";
import type { DB } from "@/server/db/client";
import { folder, map, mapActivity, mapFavorite, mapMember, mapView, meeting, project, projectMember, scheduleItem, storedFile, user } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { emitAccessChanged } from "@/server/events";
import { fromOutline } from "@/lib/mindmap/outline";
import { NEW_MAP_LAYOUT, TEMPLATES, type TemplateKey } from "@/lib/mindmap/templates";
import { toKstDay } from "@/server/time";
import {
  can,
  canCreateMapInProject,
  getMapAccess,
  resolveMapAccess,
  type Access,
  type Action,
  type MapAccess,
} from "@/server/authz/permissions";
import type { MeetingBadge } from "@/server/meetings/listing";
import { removeMeetingFiles } from "@/server/meetings/files";
import { dropBytes, projectQuota, projectUsage, QUOTA_FULL_MESSAGE, removeFilesWhere } from "@/server/storage/files";
import { meetingsEnabled } from "@/server/meetings/flag";
import { ensurePersonalProject, getProjectRole } from "@/server/services/projects";

/** Map row without the (large) Yjs state. */
export type MapRow = Omit<typeof map.$inferSelect, "ydoc">;
export type FolderRow = typeof folder.$inferSelect;

export interface MapListItem {
  id: string;
  title: string;
  projectId: string;
  projectName: string;
  folderId: string | null;
  templateKey: string | null;
  tags: string[];
  createdAt: Date;
  updatedAt: Date;
  /** The "updated" sort key: greatest(edited, my last view). */
  recentAt: Date;
  isFavorite: boolean;
  access: Access;
  sharedWithMe: boolean;
  /** Set by withMeetings (meetings/listing.ts): this is a meeting's map and the viewer can see the meeting. */
  meeting?: MeetingBadge;
}

export interface MapFilter {
  projectId?: string;
  folderId?: string;
  tag?: string;
  favoritesOnly?: boolean;
  query?: string;
  sort: "updated" | "created";
}

const { ydoc: _omitYdoc, ...mapColumns } = getTableColumns(map);
void _omitYdoc;

const forbidden = () => new AppError("FORBIDDEN", "권한이 없습니다");
const notFound = () => new AppError("NOT_FOUND", "맵을 찾을 수 없습니다");

function validTitle(title: unknown): string {
  const t = typeof title === "string" ? title.replace(/\s+/g, " ").trim() : "";
  if (!t || t.length > 200) throw new AppError("VALIDATION", "맵 제목을 1~200자로 입력하세요");
  return t;
}

function validTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) throw new AppError("VALIDATION", "잘못된 태그입니다");
  const out: string[] = [];
  for (const t of tags) {
    const s = typeof t === "string" ? t.trim() : "";
    if (!s || s.length > 30) throw new AppError("VALIDATION", "태그는 1~30자여야 합니다");
    if (!out.includes(s)) out.push(s);
  }
  if (out.length > 20) throw new AppError("VALIDATION", "태그는 최대 20개입니다");
  return out;
}

/** Admin flag of an active, non-banned user; null when the user may not use the service. */
async function activeUser(db: DB, userId: string): Promise<{ isAdmin: boolean } | null> {
  const [u] = await db
    .select({ role: user.role, status: user.status, banned: user.banned })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  if (!u || u.status !== "active" || u.banned) return null;
  return { isAdmin: u.role === "admin" };
}

async function requireAccess(db: DB, userId: string, mapId: string, action: Action): Promise<MapAccess> {
  const access = await getMapAccess(db, userId, mapId);
  if (!access) throw notFound();
  if (!can(access, action)) throw forbidden();
  return access;
}

/** Like getMapAccess but also resolves for soft-deleted maps (trash operations). */
async function trashAccess(db: DB, userId: string, mapId: string): Promise<{ access: MapAccess; deleted: boolean }> {
  const u = await activeUser(db, userId);
  if (!u) throw notFound();
  const [m] = await db
    .select({ projectId: map.projectId, deletedAt: map.deletedAt })
    .from(map)
    .where(eq(map.id, mapId))
    .limit(1);
  if (!m) throw notFound();
  const projectRole = await getProjectRole(db, userId, m.projectId);
  const [mm] = await db
    .select({ role: mapMember.role })
    .from(mapMember)
    .where(and(eq(mapMember.mapId, mapId), eq(mapMember.userId, userId)))
    .limit(1);
  const access = resolveMapAccess({ isAdmin: u.isAdmin, projectRole, mapRole: mm?.role ?? null });
  if (!access) throw notFound();
  return { access, deleted: !!m.deletedAt };
}

/** Everyone with access to the map: project members and map invitees. */
async function accessUserIds(db: DB, mapId: string, projectId: string): Promise<string[]> {
  const pm = await db.select({ id: projectMember.userId }).from(projectMember).where(eq(projectMember.projectId, projectId));
  const mm = await db.select({ id: mapMember.userId }).from(mapMember).where(eq(mapMember.mapId, mapId));
  return [...new Set([...pm, ...mm].map((r) => r.id))];
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, "\\$&");

/** What the editor page needs about one map; null when the user may not view it. */
export async function getMapSummary(
  db: DB,
  userId: string,
  mapId: string,
): Promise<{ id: string; title: string; projectId: string; projectName: string; isPersonal: boolean; access: MapAccess } | null> {
  const access = await getMapAccess(db, userId, mapId);
  if (!access || !can(access, "view")) return null;
  const [m] = await db
    .select({ id: map.id, title: map.title, projectId: map.projectId, projectName: project.name, isPersonal: project.isPersonal })
    .from(map)
    .innerJoin(project, eq(project.id, map.projectId))
    .where(eq(map.id, mapId))
    .limit(1);
  return m ? { ...m, access } : null;
}

// ---------------------------------------------------------------- create

export async function createMap(
  db: DB,
  userId: string,
  input: { projectId?: string; title: string; templateKey: TemplateKey; folderId?: string },
): Promise<MapRow> {
  const title = validTitle(input?.title);
  const tpl = Object.prototype.hasOwnProperty.call(TEMPLATES, input?.templateKey) ? TEMPLATES[input.templateKey] : null;
  if (!tpl) throw new AppError("VALIDATION", "알 수 없는 템플릿입니다");
  const u = await activeUser(db, userId);
  if (!u) throw forbidden();

  const projectId = input.projectId ?? (await ensurePersonalProject(db, userId)).id;
  const role = await getProjectRole(db, userId, projectId);
  if (!canCreateMapInProject(u.isAdmin, role)) throw forbidden();
  const [p] = await db.select({ deletedAt: project.deletedAt }).from(project).where(eq(project.id, projectId)).limit(1);
  if (!p || p.deletedAt) throw new AppError("NOT_FOUND", "프로젝트를 찾을 수 없습니다");

  if (input.folderId) {
    const [f] = await db.select({ projectId: folder.projectId }).from(folder).where(eq(folder.id, input.folderId)).limit(1);
    if (!f || f.projectId !== projectId) throw new AppError("VALIDATION", "폴더가 이 프로젝트에 없습니다");
  }

  const doc = new Y.Doc();
  fromOutline(doc, input.templateKey === "blank" ? `- ${title}` : tpl.outline, { layout: NEW_MAP_LAYOUT });
  const ydoc = Buffer.from(Y.encodeStateAsUpdate(doc));
  doc.destroy();

  const now = new Date();
  return db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    const [row] = await t
      .insert(map)
      .values({
        projectId,
        folderId: input.folderId ?? null,
        title,
        templateKey: input.templateKey,
        createdBy: userId,
        createdAt: now,
        updatedAt: now,
        ydoc,
      })
      .returning(mapColumns);
    await t
      .insert(mapActivity)
      .values({ mapId: row.id, userId, kind: "created", day: toKstDay(now) })
      .onConflictDoNothing();
    return row;
  });
}

// ---------------------------------------------------------------- list

export async function listMaps(db: DB, userId: string, filter: MapFilter): Promise<MapListItem[]> {
  const u = await activeUser(db, userId);
  if (!u) return [];

  const conds: (SQL | undefined)[] = [isNull(map.deletedAt), isNull(project.deletedAt)];
  if (!u.isAdmin) conds.push(or(isNotNull(projectMember.role), isNotNull(mapMember.role)));
  if (filter.projectId) conds.push(eq(map.projectId, filter.projectId));
  if (filter.folderId) conds.push(eq(map.folderId, filter.folderId));
  if (filter.favoritesOnly) conds.push(isNotNull(mapFavorite.mapId));
  if (filter.tag) {
    conds.push(sql`exists (select 1 from unnest(${map.tags}) as tg where lower(tg) = lower(${filter.tag}))`);
  }
  const q = filter.query?.trim();
  if (q) {
    const pat = `%${likeEscape(q)}%`;
    conds.push(
      or(
        sql`${map.title} ilike ${pat} escape '\\'`,
        sql`exists (select 1 from unnest(${map.tags}) as tg where tg ilike ${pat} escape '\\')`,
      ),
    );
  }

  const rows = await db
    .select({
      id: map.id,
      title: map.title,
      projectId: map.projectId,
      projectName: project.name,
      folderId: map.folderId,
      templateKey: map.templateKey,
      tags: map.tags,
      createdAt: map.createdAt,
      updatedAt: map.updatedAt,
      recentAt: recentAt(map.updatedAt, mapView.viewedAt).mapWith(map.updatedAt),
      favorite: mapFavorite.mapId,
      projectRole: projectMember.role,
      mapRole: mapMember.role,
    })
    .from(map)
    .innerJoin(project, eq(project.id, map.projectId))
    .leftJoin(projectMember, and(eq(projectMember.projectId, map.projectId), eq(projectMember.userId, userId)))
    .leftJoin(mapMember, and(eq(mapMember.mapId, map.id), eq(mapMember.userId, userId)))
    .leftJoin(mapFavorite, and(eq(mapFavorite.mapId, map.id), eq(mapFavorite.userId, userId)))
    .leftJoin(mapView, and(eq(mapView.mapId, map.id), eq(mapView.userId, userId)))
    .where(and(...conds))
    // "updated" = recently edited (by anyone) or opened by me, whichever is later
    .orderBy(filter.sort === "created" ? desc(map.createdAt) : desc(recentAt(map.updatedAt, mapView.viewedAt)), asc(map.id));

  return rows.map((r) => {
    const access = resolveMapAccess({ isAdmin: u.isAdmin, projectRole: r.projectRole, mapRole: r.mapRole })!;
    return {
      id: r.id,
      title: r.title,
      projectId: r.projectId,
      projectName: r.projectName,
      folderId: r.folderId,
      templateKey: r.templateKey,
      tags: r.tags,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      recentAt: r.recentAt,
      isFavorite: r.favorite !== null,
      access: access.level,
      sharedWithMe: r.projectRole === null && r.mapRole !== null,
    };
  });
}

// ---------------------------------------------------------------- activity

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ACTIVITY_DAYS = 62;

/** 'YYYY-MM-DD' that is a real calendar date (rejects 2026-13-45, 2026-02-30). */
export function isRealDay(s: unknown): s is string {
  if (typeof s !== "string" || !DAY.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export async function listMapActivity(
  db: DB,
  userId: string,
  range: { from: string; to: string },
): Promise<{ day: string; mapId: string; title: string; kind: "created" | "edited" }[]> {
  if (!isRealDay(range?.from) || !isRealDay(range?.to)) {
    throw new AppError("VALIDATION", "날짜 형식은 YYYY-MM-DD 입니다");
  }
  const span = (Date.parse(range.to) - Date.parse(range.from)) / 86_400_000;
  if (span < 0 || span > MAX_ACTIVITY_DAYS) {
    throw new AppError("VALIDATION", `조회 기간은 시작일부터 ${MAX_ACTIVITY_DAYS}일 이내여야 합니다`);
  }
  const u = await activeUser(db, userId);
  if (!u) return [];
  const conds: (SQL | undefined)[] = [
    isNull(map.deletedAt),
    isNull(project.deletedAt),
    gte(mapActivity.day, range.from),
    lte(mapActivity.day, range.to),
  ];
  if (!u.isAdmin) conds.push(or(isNotNull(projectMember.role), isNotNull(mapMember.role)));
  return db
    .selectDistinct({ day: mapActivity.day, mapId: map.id, title: map.title, kind: mapActivity.kind })
    .from(mapActivity)
    .innerJoin(map, eq(map.id, mapActivity.mapId))
    .innerJoin(project, eq(project.id, map.projectId))
    .leftJoin(projectMember, and(eq(projectMember.projectId, map.projectId), eq(projectMember.userId, userId)))
    .leftJoin(mapMember, and(eq(mapMember.mapId, map.id), eq(mapMember.userId, userId)))
    .where(and(...conds))
    .orderBy(asc(mapActivity.day), asc(map.id), asc(mapActivity.kind));
}

/**
 * Called by realtime persistence: bumps updatedAt (never backwards) and records one
 * 'edited' row per KST day.
 */
export async function recordMapEdited(db: DB, mapId: string, userId: string, at: Date): Promise<void> {
  await db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    await t
      .update(map)
      .set({ updatedAt: sql`greatest(${map.updatedAt}, ${sql.param(at, map.updatedAt)}::timestamp)` })
      .where(eq(map.id, mapId));
    await t
      .insert(mapActivity)
      .values({ mapId, userId, kind: "edited", day: toKstDay(at) })
      .onConflictDoNothing();
  });
}

// ---------------------------------------------------------------- edit

export async function renameMap(db: DB, userId: string, mapId: string, title: string): Promise<void> {
  const t = validTitle(title);
  await requireAccess(db, userId, mapId, "edit");
  await db.update(map).set({ title: t, updatedAt: new Date() }).where(eq(map.id, mapId));
}

export async function setMapTags(db: DB, userId: string, mapId: string, tags: string[]): Promise<void> {
  const clean = validTags(tags);
  await requireAccess(db, userId, mapId, "edit");
  await db.update(map).set({ tags: clean, updatedAt: new Date() }).where(eq(map.id, mapId));
}

export async function setFavorite(db: DB, userId: string, mapId: string, on: boolean): Promise<void> {
  await requireAccess(db, userId, mapId, "view");
  if (on) {
    await db.insert(mapFavorite).values({ userId, mapId }).onConflictDoNothing();
  } else {
    await db.delete(mapFavorite).where(and(eq(mapFavorite.userId, userId), eq(mapFavorite.mapId, mapId)));
  }
}

export async function createFolder(db: DB, userId: string, projectId: string, name: string): Promise<FolderRow> {
  const n = typeof name === "string" ? name.trim() : "";
  if (!n || n.length > 100) throw new AppError("VALIDATION", "폴더 이름을 1~100자로 입력하세요");
  const u = await activeUser(db, userId);
  if (!u) throw forbidden();
  const role = await getProjectRole(db, userId, projectId);
  if (!canCreateMapInProject(u.isAdmin, role)) throw forbidden();
  const [p] = await db.select({ deletedAt: project.deletedAt }).from(project).where(eq(project.id, projectId)).limit(1);
  if (!p || p.deletedAt) throw new AppError("NOT_FOUND", "프로젝트를 찾을 수 없습니다");
  const [f] = await db.insert(folder).values({ projectId, name: n }).returning();
  return f;
}

export async function listFolders(db: DB, userId: string, projectId: string): Promise<FolderRow[]> {
  const u = await activeUser(db, userId);
  const role = u ? await getProjectRole(db, userId, projectId) : null;
  if (!u || (!role && !u.isAdmin)) throw forbidden();
  return db.select().from(folder).where(eq(folder.projectId, projectId)).orderBy(asc(folder.name));
}

export async function moveMapToFolder(db: DB, userId: string, mapId: string, folderId: string | null): Promise<void> {
  await requireAccess(db, userId, mapId, "moveMap");
  if (folderId) {
    const [m] = await db.select({ projectId: map.projectId }).from(map).where(eq(map.id, mapId)).limit(1);
    const [f] = await db.select({ projectId: folder.projectId }).from(folder).where(eq(folder.id, folderId)).limit(1);
    if (!m || !f || f.projectId !== m.projectId) throw new AppError("VALIDATION", "폴더가 이 프로젝트에 없습니다");
  }
  await db.update(map).set({ folderId }).where(eq(map.id, mapId));
}

/**
 * Moves a map to another project. Map invites are dropped (they were scoped to the old
 * location); everyone who had access before gets an accessChanged so live sessions re-check.
 */
export async function moveMapToProject(db: DB, userId: string, mapId: string, targetProjectId: string): Promise<void> {
  const access = await requireAccess(db, userId, mapId, "moveMap");
  // Leaving the project takes the map (and its files) away from the project's members: owner or admin only.
  if (!access.isAdmin && access.projectRole !== "owner") throw forbidden();
  const targetRole = await getProjectRole(db, userId, targetProjectId);
  if (!canCreateMapInProject(access.isAdmin, targetRole)) throw forbidden();
  const [target] = await db.select({ deletedAt: project.deletedAt }).from(project).where(eq(project.id, targetProjectId)).limit(1);
  if (!target || target.deletedAt) throw new AppError("NOT_FOUND", "프로젝트를 찾을 수 없습니다");

  const [m] = await db.select({ projectId: map.projectId }).from(map).where(eq(map.id, mapId)).limit(1);
  if (!m) throw notFound();
  if (m.projectId === targetProjectId) return;

  let affected: string[] = [];
  const quota = await projectQuota(db);
  await db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    // the map's attachments move with it: the target project must have room (same lock as saveFile)
    await t.select({ id: project.id }).from(project).where(eq(project.id, targetProjectId)).for("update");
    const [{ moving }] = await t
      .select({ moving: sql<number>`coalesce(sum(${storedFile.size}), 0)`.mapWith(Number) })
      .from(storedFile)
      .where(and(eq(storedFile.mapId, mapId), eq(storedFile.driver, "local")));
    if (moving > 0 && (await projectUsage(t, targetProjectId)) + moving > quota) throw new AppError("VALIDATION", QUOTA_FULL_MESSAGE);
    affected = await accessUserIds(t, mapId, m.projectId);
    await t.delete(mapMember).where(eq(mapMember.mapId, mapId));
    // Schedule items belong to the old project: drop their link to the map that left it.
    await t.update(scheduleItem).set({ mapId: null }).where(eq(scheduleItem.mapId, mapId));
    await t.update(map).set({ projectId: targetProjectId, folderId: null, updatedAt: new Date() }).where(eq(map.id, mapId));
    // its attachments move with it: they count toward the project that can see them
    await t.update(storedFile).set({ projectId: targetProjectId }).where(eq(storedFile.mapId, mapId));
  });
  for (const id of affected) emitAccessChanged({ userId: id, mapId });
}

// ---------------------------------------------------------------- trash

const RECORDING_MAP_MESSAGE = "녹음 중인 회의의 맵은 지울 수 없어요";
/** Meetings off: the user cannot see the meeting, so say nothing about it. */
const BUSY_MAP_MESSAGE = "진행 중인 작업이 있어 지금은 지울 수 없어요";
const FOREIGN_MEETING_PURGE_MESSAGE = "다른 프로젝트 회의가 함께 있어 영구 삭제할 수 없어요";

/**
 * Sends the map to the trash. Its live meetings go with it (same `deletedAt`, so restore can match them) when the user
 * may manage them (project owner/editor of the meeting's project, or admin); otherwise they stay as meeting-only rows.
 * Deleting a map already in the trash is a no-op: a new stamp would part it from its meetings' stamp.
 */
export async function softDeleteMap(db: DB, userId: string, mapId: string): Promise<void> {
  const access = await requireAccess(db, userId, mapId, "deleteMap");
  const [m] = await db.select({ projectId: map.projectId }).from(map).where(eq(map.id, mapId)).limit(1);
  if (!m) throw notFound();
  const users = await accessUserIds(db, mapId, m.projectId);
  const now = new Date();
  const done = await db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    const meetings = await t
      .select({ id: meeting.id, status: meeting.status, projectId: meeting.projectId })
      .from(meeting)
      .where(and(eq(meeting.mapId, mapId), isNull(meeting.deletedAt)))
      .for("update");
    if (meetings.some((x) => x.status === "recording")) throw new AppError("CONFLICT", meetingsEnabled() ? RECORDING_MAP_MESSAGE : BUSY_MAP_MESSAGE);
    const moved = await t
      .update(map)
      .set({ deletedAt: now })
      .where(and(eq(map.id, mapId), isNull(map.deletedAt)))
      .returning({ id: map.id });
    if (!moved.length) return false;
    const carried: string[] = [];
    for (const x of meetings) {
      if (canCreateMapInProject(access.isAdmin, await getProjectRole(t, userId, x.projectId))) carried.push(x.id);
    }
    if (carried.length) await t.update(meeting).set({ deletedAt: now }).where(inArray(meeting.id, carried));
    return true;
  });
  if (done) for (const id of users) emitAccessChanged({ userId: id, mapId });
}

/**
 * Restores the map and the meetings hidden with it (same `deletedAt`); a meeting deleted on its own stays deleted.
 * The carried meeting is revived whatever the restorer's meeting rights: restore undoes a delete made by someone who
 * could manage it, reviving only shows it to its own project again, and left hidden beside a live map the sweep would
 * remove its audio.
 */
export async function restoreMap(db: DB, userId: string, mapId: string): Promise<void> {
  const { access, deleted } = await trashAccess(db, userId, mapId);
  if (!deleted) throw notFound();
  if (!can(access, "deleteMap")) throw forbidden();
  const [m] = await db.select({ projectId: map.projectId, deletedAt: map.deletedAt }).from(map).where(eq(map.id, mapId)).limit(1);
  if (!m?.deletedAt) throw notFound();
  const at = m.deletedAt;
  const done = await db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    // only the delete we read: a racing re-delete or restore wins, this one stops
    const back = await t
      .update(map)
      .set({ deletedAt: null })
      .where(and(eq(map.id, mapId), eq(map.deletedAt, at)))
      .returning({ id: map.id });
    if (!back.length) return false;
    const withMap = and(eq(meeting.mapId, mapId), eq(meeting.deletedAt, at));
    // a job cut off while hidden left its status behind with no job running: queue it again
    await t
      .update(meeting)
      .set({ status: "queued", progress: 0 })
      .where(and(withMap, inArray(meeting.status, ["transcribing", "diarizing", "reporting"])));
    await t.update(meeting).set({ deletedAt: null }).where(withMap);
    return true;
  });
  if (!done) throw notFound();
  for (const id of await accessUserIds(db, mapId, m.projectId)) emitAccessChanged({ userId: id, mapId });
}

/** Deleted maps in live projects the user may restore (project owner/editor, or admin). */
export async function listTrash(db: DB, userId: string): Promise<(MapRow & { projectName: string; hasMeeting: boolean })[]> {
  const u = await activeUser(db, userId);
  if (!u) return [];
  const conds: (SQL | undefined)[] = [isNotNull(map.deletedAt), isNull(project.deletedAt)];
  if (!u.isAdmin) conds.push(inArray(projectMember.role, ["owner", "editor"]));
  return db
    .select({
      ...mapColumns,
      projectName: project.name,
      // a meeting hidden with this map (restore brings it back)
      hasMeeting: u.isAdmin
        ? sql<boolean>`exists (select 1 from ${meeting} where ${meeting.mapId} = ${map.id} and ${meeting.deletedAt} = ${map.deletedAt})`
        : sql<boolean>`exists (select 1 from ${meeting} join ${projectMember} pm on pm.project_id = ${meeting.projectId} and pm.user_id = ${userId}
            where ${meeting.mapId} = ${map.id} and ${meeting.deletedAt} = ${map.deletedAt})`,
    })
    .from(map)
    .innerJoin(project, eq(project.id, map.projectId))
    .leftJoin(projectMember, and(eq(projectMember.projectId, map.projectId), eq(projectMember.userId, userId)))
    .where(and(...conds))
    .orderBy(desc(map.deletedAt));
}

/**
 * Permanently deletes a trashed map. Project owners (or admins) only. The meetings hidden with it lose their files (their
 * rows stay hidden); a meeting the purger may not manage blocks the purge instead.
 */
export async function purgeMap(db: DB, userId: string, mapId: string): Promise<void> {
  const { access, deleted } = await trashAccess(db, userId, mapId);
  if (!deleted) throw notFound();
  if (!can(access, "manageProject")) throw forbidden();
  const { hidden, attachmentRefs } = await db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    const [m] = await t
      .select({ deletedAt: map.deletedAt })
      .from(map)
      .where(and(eq(map.id, mapId), isNotNull(map.deletedAt)))
      .for("update");
    if (!m?.deletedAt) throw notFound();
    // the FK nulls meeting.mapId on delete: collect the meetings hidden with it first
    const rows = await t
      .select({ id: meeting.id, projectId: meeting.projectId })
      .from(meeting)
      .where(and(eq(meeting.mapId, mapId), eq(meeting.deletedAt, m.deletedAt)))
      .for("update");
    for (const r of rows) {
      if (!canCreateMapInProject(access.isAdmin, await getProjectRole(t, userId, r.projectId))) {
        throw new AppError("CONFLICT", FOREIGN_MEETING_PURGE_MESSAGE);
      }
    }
    // the FK cascade drops the map's attachment rows: keep their keys to remove the bytes after commit
    const files = await t
      .select({ ref: storedFile.ref, driver: storedFile.driver, connectionId: storedFile.connectionId })
      .from(storedFile)
      .where(eq(storedFile.mapId, mapId));
    await t.delete(map).where(eq(map.id, mapId));
    return { hidden: rows.map((r) => r.id), attachmentRefs: files };
  });
  for (const f of attachmentRefs) await dropBytes(db, f);
  const still = hidden.length
    ? await db.select({ id: meeting.id }).from(meeting).where(and(inArray(meeting.id, hidden), isNotNull(meeting.deletedAt)))
    : [];
  for (const { id } of still) {
    await removeFilesWhere(db, { meetingId: id });
    // a file still held open keeps the folder: the queue's maintenance sweep retries it
    await removeMeetingFiles(id).catch((e) => console.warn(`[meetings] ${id} files not removed yet`, (e as Error).message));
  }
}

// ---------------------------------------------------------------- people

const PEOPLE_TTL_MS = 30_000;
const MAX_STAMPERS = 500;
const peopleCache = new Map<string, { at: number; people: { id: string; nickname: string }[] }>();

/** Test hook. */
export function clearPeopleCache(): void {
  peopleCache.clear();
}

/**
 * Who can appear as an editor of this map: project members, map members and every user id
 * found in the node edit stamps (live document when open, else the stored one). Requires view.
 * The result is cached per map for 30 s (access is still checked on every call).
 *
 * Known, accepted exposure: a doc imported from elsewhere can carry stamp ids of users who
 * are not members here; only those found in this map's own doc are returned (nickname + id).
 */
export async function listMapPeople(
  db: DB,
  collab: { getLiveState(mapId: string): Uint8Array | null } | null,
  userId: string,
  mapId: string,
): Promise<{ id: string; nickname: string }[]> {
  const access = await getMapAccess(db, userId, mapId);
  if (!access || !can(access, "view")) throw forbidden();
  const hit = peopleCache.get(mapId);
  if (hit && Date.now() - hit.at < PEOPLE_TTL_MS) return hit.people;
  const [m] = await db.select({ projectId: map.projectId, ydoc: map.ydoc }).from(map).where(eq(map.id, mapId)).limit(1);
  if (!m) throw notFound();
  const ids = new Set(await accessUserIds(db, mapId, m.projectId));
  const state = collab?.getLiveState(mapId) ?? m.ydoc;
  if (state) {
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, state);
      const stampers = new Set<string>();
      for (const n of (doc.getMap("nodes") as Y.Map<Y.Map<unknown>>).values()) {
        const by = n.get("editedBy");
        if (typeof by === "string") stampers.add(by);
      }
      for (const id of [...stampers].slice(0, MAX_STAMPERS)) ids.add(id);
    } finally {
      doc.destroy();
    }
  }
  const people = ids.size
    ? await db.select({ id: user.id, nickname: user.name }).from(user).where(inArray(user.id, [...ids]))
    : [];
  peopleCache.set(mapId, { at: Date.now(), people });
  return people;
}

/** greatest(edited, my last view); a never-viewed row counts by its edit time. */
export const recentAt = (edited: SQL | typeof map.updatedAt, viewed: typeof mapView.viewedAt) =>
  sql`greatest(${edited}, coalesce(${viewed}, ${edited}))`;

/** Stamps the user's last open of a map (best effort: a failure never blocks opening). */
export async function recordMapView(db: DB, userId: string, mapId: string): Promise<void> {
  try {
    const now = new Date();
    await db.insert(mapView).values({ userId, mapId, viewedAt: now }).onConflictDoUpdate({ target: [mapView.userId, mapView.mapId], set: { viewedAt: now } });
  } catch (e) {
    console.error("[maps] recordMapView failed", e);
  }
}
