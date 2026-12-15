import { and, eq, ne } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { storageConnection, user } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { canCreateMapInProject } from "@/server/authz/permissions";
import { getProjectRole } from "@/server/services/projects";
import { connectionUsable, projectConnection } from "./connections";

/** A project's storage (spec 2026-12-15-external-storage 4.3): ours, or a Google Drive connected by a manager. */

export type ProjectStorage =
  | { kind: "local"; canManage: boolean }
  | { kind: "google"; email: string | null; ownerNickname: string; status: "ok" | "broken"; canManage: boolean };

async function roleFor(db: DB, u: SessionUser, projectId: string) {
  const role = await getProjectRole(db, u.id, projectId);
  if (!role && u.role !== "admin") throw new AppError("NOT_FOUND", "프로젝트를 찾을 수 없습니다");
  return canCreateMapInProject(u.role === "admin", role);
}

/** What the project's 「저장소」 card and header show (members). A connection whose owner lost the bundle reads broken. */
export async function projectStorage(db: DB, u: SessionUser, projectId: string): Promise<ProjectStorage> {
  const canManage = await roleFor(db, u, projectId);
  const c = await projectConnection(db, projectId);
  if (!c) return { kind: "local", canManage };
  const [o] = await db.select({ name: user.name }).from(user).where(eq(user.id, c.ownerUserId)).limit(1);
  const ok = await connectionUsable(db, c);
  // the Google address is for the people who manage the storage; members see whose account it is
  return { kind: "google", email: canManage ? c.accountEmail : null, ownerNickname: o?.name ?? "연결한 사람", status: ok ? "ok" : "broken", canManage };
}

/**
 * 「우리 저장소로 되돌리기」 (manage): new files go to our storage again. The connection is retired, not revoked, so
 * the files already in Drive stay downloadable through it.
 */
export async function switchToLocalStorage(db: DB, u: SessionUser, projectId: string): Promise<void> {
  if (!(await roleFor(db, u, projectId))) throw new AppError("FORBIDDEN", "저장소를 바꿀 권한이 없어요");
  await db
    .update(storageConnection)
    .set({ status: "retired" })
    .where(and(eq(storageConnection.projectId, projectId), ne(storageConnection.status, "retired")));
}
