import { randomBytes } from "node:crypto";
import { and, asc, eq, gt, ilike, isNull, ne } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { map, mapMember, project, projectMember, signupInvite, user } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { emitAccessChanged } from "@/server/events";
import {
  addMemberLocked,
  ensurePersonalProject,
  getProjectRole,
  setMemberRole,
  type ProjectRole,
} from "@/server/services/projects";
import type { MapRole } from "@/server/authz/permissions";
import { MEETING_AI_USER_ID } from "@/server/meetings/system-user";
import { notifyInvite } from "@/server/mail/notify";

const PROJECT_ROLES: readonly ProjectRole[] = ["owner", "editor", "viewer"];
const MAP_ROLES: readonly MapRole[] = ["editor", "viewer"];

export async function searchUsers(db: DB, query: string, limit = 10) {
  const q = (query ?? "").trim();
  if (!q) return [];
  const like = `${q.replace(/[\\%_]/g, "\\$&")}%`;
  const rows = await db
    .select({ id: user.id, username: user.username, nickname: user.name })
    .from(user)
    .where(and(eq(user.status, "active"), ne(user.id, MEETING_AI_USER_ID), ilike(user.username, like)))
    .orderBy(asc(user.username))
    .limit(Math.min(Math.max(limit, 1), 50));
  return rows.map((r) => ({ id: r.id, username: r.username ?? "", nickname: r.nickname }));
}

async function activeUserByUsername(db: DB, username: string) {
  const [u] = await db
    .select({ id: user.id })
    .from(user)
    .where(
      and(
        eq(user.username, String(username ?? "").trim().toLowerCase()),
        eq(user.status, "active"),
        ne(user.id, MEETING_AI_USER_ID), // system user: never invited
      ),
    )
    .limit(1);
  if (!u) throw new AppError("NOT_FOUND", "사용자를 찾을 수 없습니다");
  return u;
}

export async function inviteToProject(
  db: DB,
  actorId: string,
  projectId: string,
  username: string,
  role: ProjectRole,
): Promise<void> {
  if (!PROJECT_ROLES.includes(role)) throw new AppError("VALIDATION", "잘못된 역할입니다");
  const target = await activeUserByUsername(db, username);
  const [was] = await db
    .select({ role: projectMember.role })
    .from(projectMember)
    .where(and(eq(projectMember.projectId, projectId), eq(projectMember.userId, target.id)))
    .limit(1);
  await setMemberRole(db, actorId, projectId, target.id, role);
  // a role change of an existing member is not an invite; best-effort, never throws
  if (!was) await notifyInvite(db, { actorId, inviteeId: target.id, target: "project", targetId: projectId });
}

/** Active map whose project the actor owns; NOT_FOUND / FORBIDDEN otherwise. */
async function requireMapProjectOwner(db: DB, actorId: string, mapId: string) {
  const [m] = await db
    .select({ projectId: map.projectId, deletedAt: map.deletedAt, isPersonal: project.isPersonal })
    .from(map)
    .innerJoin(project, eq(project.id, map.projectId))
    .where(eq(map.id, mapId))
    .limit(1);
  if (!m) throw new AppError("NOT_FOUND", "맵을 찾을 수 없습니다");
  const role = await getProjectRole(db, actorId, m.projectId);
  if (!role || m.deletedAt) throw new AppError("NOT_FOUND", "맵을 찾을 수 없습니다");
  if (role !== "owner") throw new AppError("FORBIDDEN", "소유자만 할 수 있습니다");
  return m;
}

export async function inviteToMap(db: DB, actorId: string, mapId: string, username: string, role: MapRole): Promise<void> {
  if (!MAP_ROLES.includes(role)) throw new AppError("VALIDATION", "잘못된 역할입니다");
  const m = await requireMapProjectOwner(db, actorId, mapId);
  if (m.isPersonal) throw new AppError("PERSONAL_PROJECT", "개인 프로젝트의 맵에는 초대할 수 없습니다");
  const target = await activeUserByUsername(db, username);
  const [was] = await db
    .select({ role: mapMember.role })
    .from(mapMember)
    .where(and(eq(mapMember.mapId, mapId), eq(mapMember.userId, target.id)))
    .limit(1);
  await db
    .insert(mapMember)
    .values({ mapId, userId: target.id, role })
    .onConflictDoUpdate({ target: [mapMember.mapId, mapMember.userId], set: { role } });
  emitAccessChanged({ userId: target.id, mapId });
  if (!was) await notifyInvite(db, { actorId, inviteeId: target.id, target: "map", targetId: mapId });
}

export async function removeMapInvite(db: DB, actorId: string, mapId: string, userId: string): Promise<void> {
  await requireMapProjectOwner(db, actorId, mapId);
  const res = await db
    .delete(mapMember)
    .where(and(eq(mapMember.mapId, mapId), eq(mapMember.userId, userId)))
    .returning({ userId: mapMember.userId });
  if (!res.length) throw new AppError("NOT_FOUND", "초대를 찾을 수 없습니다");
  emitAccessChanged({ userId, mapId });
}

export async function createSignupInvite(
  db: DB,
  actorId: string,
  o: { projectId?: string; role?: ProjectRole; expiresInDays?: number } = {},
): Promise<{ token: string; url: string }> {
  const role = o.role ?? "editor";
  if (!PROJECT_ROLES.includes(role)) throw new AppError("VALIDATION", "잘못된 역할입니다");
  const days = o.expiresInDays ?? 7;
  if (!Number.isFinite(days) || days <= 0 || days > 365) throw new AppError("VALIDATION", "유효기간이 올바르지 않습니다");

  if (o.projectId) {
    const [p] = await db.select().from(project).where(eq(project.id, o.projectId)).limit(1);
    const pr = await getProjectRole(db, actorId, o.projectId);
    if (!p || !pr) throw new AppError("NOT_FOUND", "프로젝트를 찾을 수 없습니다");
    if (pr !== "owner") throw new AppError("FORBIDDEN", "소유자만 할 수 있습니다");
    if (p.isPersonal) throw new AppError("PERSONAL_PROJECT", "개인 프로젝트에는 초대할 수 없습니다");
  } else {
    const [a] = await db.select({ role: user.role }).from(user).where(eq(user.id, actorId)).limit(1);
    if (a?.role !== "admin") throw new AppError("FORBIDDEN", "관리자만 할 수 있습니다");
  }

  const token = randomBytes(32).toString("base64url");
  await db.insert(signupInvite).values({
    token,
    createdBy: actorId,
    projectId: o.projectId ?? null,
    role,
    expiresAt: new Date(Date.now() + days * 86_400_000),
  });
  return { token, url: `${process.env.APP_URL ?? ""}/invite/${token}` };
}

/** Unused, unexpired invite whose creator is still allowed to issue it (active, not banned, owner of the project or admin). */
async function issuerStillValid(db: DB, token: string): Promise<boolean> {
  if (typeof token !== "string" || !token) return false;
  const [r] = await db
    .select({
      projectId: signupInvite.projectId,
      status: user.status,
      banned: user.banned,
      userRole: user.role,
    })
    .from(signupInvite)
    .innerJoin(user, eq(user.id, signupInvite.createdBy))
    .where(and(eq(signupInvite.token, token), isNull(signupInvite.usedAt), gt(signupInvite.expiresAt, new Date())))
    .limit(1);
  if (!r || r.status !== "active" || r.banned) return false;
  if (!r.projectId) return r.userRole === "admin";
  const [pm] = await db
    .select({ role: projectMember.role })
    .from(signupInvite)
    .innerJoin(projectMember, and(eq(projectMember.projectId, signupInvite.projectId), eq(projectMember.userId, signupInvite.createdBy)))
    .innerJoin(project, eq(project.id, signupInvite.projectId))
    .where(and(eq(signupInvite.token, token), isNull(project.deletedAt)))
    .limit(1);
  return pm?.role === "owner";
}

/** Pre-check before creating an account. */
export function isSignupInviteValid(db: DB, token: string): Promise<boolean> {
  return issuerStillValid(db, token);
}

/**
 * Atomically claims the token (conditional UPDATE: a race can't use it twice), activates the
 * account, creates its personal project and joins the invite's project.
 */
export async function consumeSignupInvite(db: DB, token: string, newUserId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    if (!(await issuerStillValid(t, String(token)))) {
      throw new AppError("INVITE_INVALID", "유효하지 않거나 만료된 초대입니다");
    }
    const claimed = await t
      .update(signupInvite)
      .set({ usedBy: newUserId, usedAt: new Date() })
      .where(
        and(eq(signupInvite.token, String(token)), isNull(signupInvite.usedAt), gt(signupInvite.expiresAt, new Date())),
      )
      .returning({ projectId: signupInvite.projectId, role: signupInvite.role });
    if (!claimed.length) throw new AppError("INVITE_INVALID", "유효하지 않거나 만료된 초대입니다");
    await t.update(user).set({ status: "active" }).where(eq(user.id, newUserId));
    await ensurePersonalProject(t, newUserId);
    const { projectId, role } = claimed[0];
    if (projectId) await addMemberLocked(t, projectId, newUserId, role);
  });
}
