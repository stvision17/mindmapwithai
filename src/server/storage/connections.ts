import { and, eq, isNull, ne } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { storageConnection, user } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { open, seal } from "@/server/crypto/secretBox";
import { hasFeature } from "@/server/authz/features";
import { canCreateMapInProject } from "@/server/authz/permissions";
import { getProjectRole } from "@/server/services/projects";
import { GoogleHttpError, GoogleRevokedError, refreshAccess } from "./google";

/** Outside storage connections (spec 2026-12-15-external-storage 4.3, 4.4). */

export type StorageConnectionRow = typeof storageConnection.$inferSelect;

export const brokenMessage = (nickname: string) => `저장소 연결이 끊겼어요 — ${nickname}님이 다시 연결하거나 다른 사람이 연결해 주세요`;

async function ownerNickname(db: DB, ownerUserId: string): Promise<string> {
  const [u] = await db.select({ name: user.name }).from(user).where(eq(user.id, ownerUserId)).limit(1);
  return u?.name ?? "연결한 사람";
}

export async function brokenError(db: DB, c: Pick<StorageConnectionRow, "ownerUserId">): Promise<AppError> {
  return new AppError("CONFLICT", brokenMessage(await ownerNickname(db, c.ownerUserId)));
}

/**
 * A usable access token for the connection: the stored one while it has a minute left, else refreshed and stored
 * (sealed). A refresh Google refuses marks the connection broken (CONFLICT naming who connected it).
 */
export async function accessTokenFor(db: DB, connectionId: string, o: { force?: boolean } = {}): Promise<string> {
  const [c] = await db.select().from(storageConnection).where(eq(storageConnection.id, connectionId)).limit(1);
  if (!c) throw new AppError("NOT_FOUND", "저장소 연결을 찾을 수 없어요");
  if (!o.force && c.accessToken && c.accessExpiresAt && c.accessExpiresAt.getTime() - Date.now() > 60_000) return open(c.accessToken);
  try {
    const r = await refreshAccess(open(c.refreshToken));
    await db
      .update(storageConnection)
      .set({ accessToken: seal(r.accessToken), accessExpiresAt: new Date(Date.now() + r.expiresIn * 1000) })
      .where(eq(storageConnection.id, c.id));
    return r.accessToken;
  } catch (e) {
    if (e instanceof GoogleRevokedError) {
      await db.update(storageConnection).set({ status: "broken" }).where(and(eq(storageConnection.id, c.id), ne(storageConnection.status, "retired")));
      throw await brokenError(db, c);
    }
    throw e;
  }
}

/**
 * Runs a Drive call with the connection's token. A 401 (access removed while the cached token was still valid) forces
 * one refresh: a refused refresh marks the connection broken and answers the reconnect message.
 */
export async function withDrive<T>(db: DB, connectionId: string, call: (token: string) => Promise<T>): Promise<T> {
  try {
    return await call(await accessTokenFor(db, connectionId));
  } catch (e) {
    if (!(e instanceof GoogleHttpError) || e.status !== 401) throw e;
    return call(await accessTokenFor(db, connectionId, { force: true }));
  }
}

/**
 * A project connection stores new files only while it is ok and its owner still has the storage bundle, an active
 * account and manage rights in the project (a removed or demoted owner's drive is not used any more).
 */
export async function connectionUsable(db: DB, c: StorageConnectionRow): Promise<boolean> {
  if (c.status !== "ok" || !c.folderId || !c.projectId) return false;
  const [o] = await db.select({ role: user.role, status: user.status, banned: user.banned }).from(user).where(eq(user.id, c.ownerUserId)).limit(1);
  if (!o || o.status !== "active" || o.banned) return false;
  if (!canCreateMapInProject(o.role === "admin", await getProjectRole(db, c.ownerUserId, c.projectId))) return false;
  return hasFeature(db, c.ownerUserId, "storage");
}

/** The user's personal Google connection (not retired), or null. */
export async function personalConnection(db: DB, userId: string): Promise<StorageConnectionRow | null> {
  const [c] = await db
    .select()
    .from(storageConnection)
    .where(and(eq(storageConnection.ownerUserId, userId), isNull(storageConnection.projectId), ne(storageConnection.status, "retired")))
    .limit(1);
  return c ?? null;
}

/** The project's storage connection (not retired), or null = our storage. */
export async function projectConnection(db: DB, projectId: string): Promise<StorageConnectionRow | null> {
  const [c] = await db
    .select()
    .from(storageConnection)
    .where(and(eq(storageConnection.projectId, projectId), ne(storageConnection.status, "retired")))
    .limit(1);
  return c ?? null;
}
