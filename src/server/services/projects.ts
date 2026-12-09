import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { map, mapMember, mapView, project, projectMember, user } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { emitAccessChanged } from "@/server/events";
import { MEETING_AI_USER_ID } from "@/server/meetings/system-user";

export type Project = typeof project.$inferSelect;
export type ProjectRole = "owner" | "editor" | "viewer";
export type AdminProjectRow = Project & { ownerName: string | null };

/** Admin view: every project (including personal and soft-deleted), newest first. */
export async function listAllProjects(db: DB): Promise<AdminProjectRow[]> {
  return db
    .select({
      id: project.id,
      name: project.name,
      isPersonal: project.isPersonal,
      createdBy: project.createdBy,
      createdAt: project.createdAt,
      deletedAt: project.deletedAt,
      ownerName: user.username,
    })
    .from(project)
    .leftJoin(user, eq(user.id, project.createdBy))
    .orderBy(desc(project.createdAt));
}

const ROLES: readonly ProjectRole[] = ["owner", "editor", "viewer"];

function validName(name: unknown): string {
  if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
    throw new AppError("VALIDATION", "프로젝트 이름을 1~100자로 입력하세요");
  }
  return name.trim();
}

/** Role regardless of soft-delete state (internal). */
async function rawRole(db: DB, userId: string, projectId: string): Promise<ProjectRole | null> {
  const [r] = await db
    .select({ role: projectMember.role })
    .from(projectMember)
    .where(and(eq(projectMember.projectId, projectId), eq(projectMember.userId, userId)))
    .limit(1);
  return r?.role ?? null;
}

async function mustGetProject(db: DB, projectId: string): Promise<Project> {
  const [p] = await db.select().from(project).where(eq(project.id, projectId)).limit(1);
  if (!p) throw new AppError("NOT_FOUND", "프로젝트를 찾을 수 없습니다");
  return p;
}

/** Active (non-deleted) project the actor owns; NOT_FOUND / FORBIDDEN otherwise. */
async function requireOwner(db: DB, actorId: string, projectId: string): Promise<Project> {
  const p = await mustGetProject(db, projectId);
  const role = await rawRole(db, actorId, projectId);
  if (!role) throw new AppError("NOT_FOUND", "프로젝트를 찾을 수 없습니다");
  if (p.deletedAt) throw new AppError("NOT_FOUND", "삭제된 프로젝트입니다");
  if (role !== "owner") throw new AppError("FORBIDDEN", "소유자만 할 수 있습니다");
  return p;
}

async function ownerCount(db: DB, projectId: string): Promise<number> {
  const rows = await db
    .select({ userId: projectMember.userId })
    .from(projectMember)
    .where(and(eq(projectMember.projectId, projectId), eq(projectMember.role, "owner")));
  return rows.length;
}

/** Serialises membership changes per project (row lock held until the tx ends). */
async function lockProject(db: DB, projectId: string): Promise<void> {
  const rows = await db.select({ id: project.id }).from(project).where(eq(project.id, projectId)).for("update");
  if (!rows.length) throw new AppError("NOT_FOUND", "프로젝트를 찾을 수 없습니다");
}

const personalError = () => new AppError("PERSONAL_PROJECT", "개인 프로젝트는 멤버를 둘 수 없습니다");

/** Everyone with access through the project: members plus map-only invitees of its maps. */
async function accessUserIds(db: DB, projectId: string): Promise<string[]> {
  const members = await db
    .select({ userId: projectMember.userId })
    .from(projectMember)
    .where(eq(projectMember.projectId, projectId));
  const invitees = await db
    .select({ userId: mapMember.userId })
    .from(mapMember)
    .innerJoin(map, eq(map.id, mapMember.mapId))
    .where(eq(map.projectId, projectId));
  return [...new Set([...members, ...invitees].map((r) => r.userId))];
}

export async function ensurePersonalProject(db: DB, userId: string): Promise<Project> {
  return db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    const [existing] = await t
      .select()
      .from(project)
      .where(and(eq(project.createdBy, userId), eq(project.isPersonal, true)))
      .limit(1);
    if (existing) return existing;
    const [p] = await t.insert(project).values({ name: "개인", createdBy: userId, isPersonal: true }).returning();
    await t.insert(projectMember).values({ projectId: p.id, userId, role: "owner" });
    return p;
  });
}

export async function createProject(db: DB, userId: string, input: { name: string }): Promise<Project> {
  const name = validName(input?.name);
  return db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    const [p] = await t.insert(project).values({ name, createdBy: userId }).returning();
    await t.insert(projectMember).values({ projectId: p.id, userId, role: "owner" });
    return p;
  });
}

/** Non-deleted projects, personal first. */
export async function listProjectsForUser(db: DB, userId: string): Promise<(Project & { myRole: ProjectRole })[]> {
  const rows = await db
    .select({ p: project, myRole: projectMember.role })
    .from(projectMember)
    .innerJoin(project, eq(project.id, projectMember.projectId))
    .where(and(eq(projectMember.userId, userId), isNull(project.deletedAt)))
    // personal first, then by the latest of: project made, any map edited, a map I opened
    .orderBy(
      desc(project.isPersonal),
      desc(sql`greatest(${project.createdAt}, (
        select max(greatest(${map.updatedAt}, coalesce(${mapView.viewedAt}, ${map.updatedAt})))
        from ${map} left join ${mapView} on ${mapView.mapId} = ${map.id} and ${mapView.userId} = ${userId}
        where ${map.projectId} = ${project.id} and ${map.deletedAt} is null
      ))`),
      desc(project.createdAt),
    );
  return rows.map((r) => ({ ...r.p, myRole: r.myRole }));
}

/** Role in a non-deleted project, or null (no access). */
export async function getProjectRole(db: DB, userId: string, projectId: string): Promise<ProjectRole | null> {
  const [r] = await db
    .select({ role: projectMember.role })
    .from(projectMember)
    .innerJoin(project, eq(project.id, projectMember.projectId))
    .where(and(eq(projectMember.projectId, projectId), eq(projectMember.userId, userId), isNull(project.deletedAt)))
    .limit(1);
  return r?.role ?? null;
}

/** Owner-only. Adds the target as a member if needed (invites reuse this). */
export async function setMemberRole(
  db: DB,
  actorId: string,
  projectId: string,
  targetUserId: string,
  role: ProjectRole,
): Promise<void> {
  if (!ROLES.includes(role)) throw new AppError("VALIDATION", "잘못된 역할입니다");
  // the meeting AI system user is never a member
  if (targetUserId === MEETING_AI_USER_ID) throw new AppError("NOT_FOUND", "사용자를 찾을 수 없습니다");
  const [target] = await db.select({ id: user.id }).from(user).where(eq(user.id, targetUserId)).limit(1);
  if (!target) throw new AppError("NOT_FOUND", "사용자를 찾을 수 없습니다");
  await db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    await lockProject(t, projectId);
    const p = await requireOwner(t, actorId, projectId);
    if (p.isPersonal) throw personalError();
    const current = await rawRole(t, targetUserId, projectId);
    if (current === "owner" && role !== "owner" && (await ownerCount(t, projectId)) <= 1) {
      throw new AppError("LAST_OWNER", "마지막 소유자의 역할은 낮출 수 없습니다");
    }
    await t
      .insert(projectMember)
      .values({ projectId, userId: targetUserId, role })
      .onConflictDoUpdate({ target: [projectMember.projectId, projectMember.userId], set: { role } });
  });
  emitAccessChanged({ userId: targetUserId, projectId });
}

/**
 * System-side membership add (signup invites): same lock + checks as setMemberRole but no
 * owner actor. Never downgrades an existing role.
 */
export async function addMemberLocked(db: DB, projectId: string, userId: string, role: ProjectRole): Promise<void> {
  if (!ROLES.includes(role)) throw new AppError("VALIDATION", "잘못된 역할입니다");
  await db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    await lockProject(t, projectId);
    const p = await mustGetProject(t, projectId);
    if (p.deletedAt) throw new AppError("NOT_FOUND", "삭제된 프로젝트입니다");
    if (p.isPersonal) throw personalError();
    if (await rawRole(t, userId, projectId)) return;
    await t.insert(projectMember).values({ projectId, userId, role });
  });
  emitAccessChanged({ userId, projectId });
}

/** Owner hands ownership to an existing member; the actor becomes editor. */
export async function transferOwnership(db: DB, actorId: string, projectId: string, toUserId: string): Promise<void> {
  if (toUserId === actorId) throw new AppError("VALIDATION", "자기 자신에게는 넘길 수 없습니다");
  await db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    await lockProject(t, projectId);
    const p = await requireOwner(t, actorId, projectId);
    if (p.isPersonal) throw personalError();
    if (!(await rawRole(t, toUserId, projectId))) {
      throw new AppError("NOT_FOUND", "대상이 프로젝트 멤버가 아닙니다");
    }
    await t
      .update(projectMember)
      .set({ role: "owner" })
      .where(and(eq(projectMember.projectId, projectId), eq(projectMember.userId, toUserId)));
    await t
      .update(projectMember)
      .set({ role: "editor" })
      .where(and(eq(projectMember.projectId, projectId), eq(projectMember.userId, actorId)));
  });
  emitAccessChanged({ userId: toUserId, projectId });
  emitAccessChanged({ userId: actorId, projectId });
}

async function dropMember(
  db: DB,
  projectId: string,
  targetUserId: string,
  check: (t: DB) => Promise<void>,
): Promise<void> {
  await db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    await lockProject(t, projectId);
    await check(t);
    const current = await rawRole(t, targetUserId, projectId);
    if (!current) throw new AppError("NOT_FOUND", "멤버를 찾을 수 없습니다");
    if (current === "owner" && (await ownerCount(t, projectId)) <= 1) {
      throw new AppError("LAST_OWNER", "마지막 소유자는 제거할 수 없습니다");
    }
    await t
      .delete(projectMember)
      .where(and(eq(projectMember.projectId, projectId), eq(projectMember.userId, targetUserId)));
  });
  emitAccessChanged({ userId: targetUserId, projectId });
}

export async function removeMember(db: DB, actorId: string, projectId: string, targetUserId: string): Promise<void> {
  await dropMember(db, projectId, targetUserId, async (t) => {
    const p = await requireOwner(t, actorId, projectId);
    if (p.isPersonal) throw personalError();
  });
}

export async function leaveProject(db: DB, userId: string, projectId: string): Promise<void> {
  await dropMember(db, projectId, userId, async (t) => {
    const p = await mustGetProject(t, projectId);
    if (p.isPersonal) throw new AppError("PERSONAL_PROJECT", "개인 프로젝트는 나갈 수 없습니다");
    if (!(await rawRole(t, userId, projectId))) throw new AppError("NOT_FOUND", "프로젝트를 찾을 수 없습니다");
  });
}

export async function softDeleteProject(db: DB, actorId: string, projectId: string): Promise<void> {
  const p = await requireOwner(db, actorId, projectId);
  if (p.isPersonal) throw new AppError("PERSONAL_PROJECT", "개인 프로젝트는 삭제할 수 없습니다");
  await db.update(project).set({ deletedAt: new Date() }).where(eq(project.id, projectId));
  for (const userId of await accessUserIds(db, projectId)) emitAccessChanged({ userId, projectId });
}

export async function restoreProject(db: DB, actorId: string, projectId: string): Promise<void> {
  const p = await mustGetProject(db, projectId);
  const role = await rawRole(db, actorId, projectId);
  if (!role || !p.deletedAt) throw new AppError("NOT_FOUND", "삭제된 프로젝트를 찾을 수 없습니다");
  if (role !== "owner") throw new AppError("FORBIDDEN", "소유자만 복원할 수 있습니다");
  await db.update(project).set({ deletedAt: null }).where(eq(project.id, projectId));
  for (const userId of await accessUserIds(db, projectId)) emitAccessChanged({ userId, projectId });
}

/** Deleted projects the user owns (trash). */
export async function listDeletedProjects(db: DB, userId: string): Promise<Project[]> {
  const rows = await db
    .select({ p: project })
    .from(projectMember)
    .innerJoin(project, eq(project.id, projectMember.projectId))
    .where(and(eq(projectMember.userId, userId), eq(projectMember.role, "owner"), isNotNull(project.deletedAt)))
    .orderBy(desc(project.deletedAt));
  return rows.map((r) => r.p);
}

/** Admin-only: make a user an owner (works even if existing owners are banned). */
export async function reassignOwner(db: DB, adminId: string, projectId: string, newOwnerUserId: string): Promise<void> {
  const [admin] = await db.select({ role: user.role }).from(user).where(eq(user.id, adminId)).limit(1);
  if (admin?.role !== "admin") throw new AppError("FORBIDDEN", "관리자만 할 수 있습니다");
  const p = await mustGetProject(db, projectId);
  if (p.isPersonal) throw personalError();
  await db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    await lockProject(t, projectId);
    if (!(await rawRole(t, newOwnerUserId, projectId))) {
      throw new AppError("VALIDATION", "대상이 프로젝트 멤버가 아닙니다");
    }
    await t
      .update(projectMember)
      .set({ role: "owner" })
      .where(and(eq(projectMember.projectId, projectId), eq(projectMember.userId, newOwnerUserId)));
  });
  emitAccessChanged({ userId: newOwnerUserId, projectId });
}

/** Members of a project (admin UI). */
export async function listMembers(db: DB, projectId: string) {
  return db
    .select({ userId: projectMember.userId, role: projectMember.role, username: user.username, nickname: user.name })
    .from(projectMember)
    .innerJoin(user, eq(user.id, projectMember.userId))
    .where(eq(projectMember.projectId, projectId));
}

/** A non-deleted project by id (callers check access separately). */
export async function getActiveProject(db: DB, projectId: string): Promise<Project | null> {
  const [p] = await db
    .select()
    .from(project)
    .where(and(eq(project.id, projectId), isNull(project.deletedAt)))
    .limit(1);
  return p ?? null;
}
