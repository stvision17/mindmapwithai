import { and, eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { map, mapMember, project, user } from "@/server/db/schema";
import { getProjectRole, type ProjectRole } from "@/server/services/projects";

export type MapRole = "editor" | "viewer";
export type Access = "admin" | "owner" | "editor" | "viewer";
export type Action = "view" | "comment" | "edit" | "deleteMap" | "moveMap" | "invite" | "manageProject";

/** Effective access plus where it came from (project role vs. map invite vs. admin). */
export type MapAccess = {
  level: Access;
  isAdmin: boolean;
  projectRole: ProjectRole | null;
  mapRole: MapRole | null;
};

const RANK: Record<Access, number> = { viewer: 1, editor: 2, owner: 3, admin: 4 };

export function resolveMapAccess(input: {
  isAdmin: boolean;
  projectRole: ProjectRole | null;
  mapRole: MapRole | null;
}): MapAccess | null {
  const levels: Access[] = [];
  if (input.isAdmin) levels.push("admin");
  if (input.projectRole) levels.push(input.projectRole);
  if (input.mapRole) levels.push(input.mapRole);
  if (!levels.length) return null;
  const level = levels.reduce((a, b) => (RANK[b] > RANK[a] ? b : a));
  return { level, isAdmin: input.isAdmin, projectRole: input.projectRole, mapRole: input.mapRole };
}

export function can(access: MapAccess | null, action: Action): boolean {
  if (!access) return false;
  const rank = RANK[access.level];
  const pr = access.projectRole;
  switch (action) {
    case "view":
    case "comment":
      return rank >= RANK.viewer;
    case "edit":
      return rank >= RANK.editor;
    case "deleteMap":
    case "moveMap":
      return access.isAdmin || pr === "owner" || pr === "editor";
    case "invite":
    case "manageProject":
      return access.isAdmin || pr === "owner";
  }
}

export function canCreateMapInProject(isAdmin: boolean, projectRole: ProjectRole | null): boolean {
  return isAdmin || projectRole === "owner" || projectRole === "editor";
}

export async function getMapAccess(db: DB, userId: string, mapId: string): Promise<MapAccess | null> {
  const [u] = await db
    .select({ role: user.role, status: user.status, banned: user.banned })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  if (!u || u.status !== "active" || u.banned) return null;
  const isAdmin = u.role === "admin";

  const [m] = await db
    .select({ projectId: map.projectId, deletedAt: map.deletedAt, projectDeletedAt: project.deletedAt })
    .from(map)
    .innerJoin(project, eq(project.id, map.projectId))
    .where(eq(map.id, mapId))
    .limit(1);
  if (!m) return null;
  if (!isAdmin && (m.deletedAt || m.projectDeletedAt)) return null;

  const projectRole = await getProjectRole(db, userId, m.projectId);
  const [mm] = await db
    .select({ role: mapMember.role })
    .from(mapMember)
    .where(and(eq(mapMember.mapId, mapId), eq(mapMember.userId, userId)))
    .limit(1);
  return resolveMapAccess({ isAdmin, projectRole, mapRole: mm?.role ?? null });
}
