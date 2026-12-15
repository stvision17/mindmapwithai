import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, inArray, isNull, lt, ne } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { project, storageConnection, storageConnectState, storedFile } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { requireFeature } from "@/server/authz/features";
import { canCreateMapInProject } from "@/server/authz/permissions";
import { getProjectRole } from "@/server/services/projects";
import { open, seal } from "@/server/crypto/secretBox";
import { authUrl, ensureFolder, exchangeCode } from "./google";

/** Connecting a Google Drive (spec 2026-12-15-external-storage 4.3, 4.4, 4.9): our own OAuth round trip with PKCE. */

export type ConnectPurpose = { kind: "personal" } | { kind: "project"; projectId: string };

const STATE_TTL_MS = 10 * 60_000;
const RESTART = "연결을 다시 시작해 주세요";
export const ROOT_FOLDER = "STVISION 마인드맵";

/** The project, when the user may choose its storage (manage access, like moving a map to the trash). */
async function manageableProject(db: DB, u: SessionUser, projectId: string): Promise<{ id: string; name: string }> {
  const [p] = await db.select({ id: project.id, name: project.name }).from(project).where(and(eq(project.id, projectId), isNull(project.deletedAt))).limit(1);
  if (!p) throw new AppError("NOT_FOUND", "프로젝트를 찾을 수 없습니다");
  if (!canCreateMapInProject(u.role === "admin", await getProjectRole(db, u.id, projectId))) {
    throw new AppError("FORBIDDEN", "저장소를 바꿀 권한이 없어요");
  }
  return p;
}

/** Checks the right to connect, records the round trip and answers Google's consent address. */
export async function startConnect(db: DB, u: SessionUser, purpose: ConnectPurpose): Promise<string> {
  await requireFeature(db, u.id, "storage");
  if (purpose.kind === "project") await manageableProject(db, u, purpose.projectId);
  // a GET can be hit repeatedly: old round trips go as new ones start
  await db.delete(storageConnectState).where(lt(storageConnectState.expiresAt, new Date()));
  const verifier = randomBytes(32).toString("base64url");
  const [st] = await db
    .insert(storageConnectState)
    .values({ userId: u.id, purpose, verifier: seal(verifier), expiresAt: new Date(Date.now() + STATE_TTL_MS) })
    .returning({ id: storageConnectState.id });
  return authUrl({ state: st.id, codeChallenge: createHash("sha256").update(verifier).digest("base64url") });
}

const backTo = (p: ConnectPurpose) => (p.kind === "personal" ? "/settings#storage" : `/projects/${p.projectId}/settings#storage`);

/** Where the callback sends the browser when Google answered with an error (the user said no). */
export async function backToFor(db: DB, u: SessionUser, state: string): Promise<string> {
  const [st] = await db.select().from(storageConnectState).where(and(eq(storageConnectState.id, state), eq(storageConnectState.userId, u.id))).limit(1);
  if (st) await db.delete(storageConnectState).where(eq(storageConnectState.id, st.id));
  return st ? backTo(st.purpose) : "/settings#storage";
}

/**
 * The callback: the state must be this user's, unexpired and unused (it is deleted on first use). The tokens are
 * stored sealed; an earlier connection for the same purpose is retired (its files stay downloadable through it).
 */
export async function finishConnect(db: DB, u: SessionUser, { state, code }: { state: string; code: string }): Promise<{ redirect: string }> {
  if (!/^[0-9a-f-]{36}$/.test(state) || !code) throw new AppError("VALIDATION", RESTART);
  const [st] = await db
    .delete(storageConnectState)
    .where(and(eq(storageConnectState.id, state), eq(storageConnectState.userId, u.id), gt(storageConnectState.expiresAt, new Date())))
    .returning();
  if (!st) throw new AppError("VALIDATION", RESTART);
  await requireFeature(db, u.id, "storage");
  const purpose = st.purpose;
  const p = purpose.kind === "project" ? await manageableProject(db, u, purpose.projectId) : null;
  const t = await exchangeCode(code, open(st.verifier));
  const folderId = p ? await ensureFolder(t.accessToken, [ROOT_FOLDER, p.name]) : null;
  await db.transaction(async (tx) => {
    const same = p
      ? and(eq(storageConnection.projectId, p.id), ne(storageConnection.status, "retired"))
      : and(eq(storageConnection.ownerUserId, u.id), isNull(storageConnection.projectId), ne(storageConnection.status, "retired"));
    await tx.update(storageConnection).set({ status: "retired" }).where(same);
    const [made] = await tx.insert(storageConnection).values({
      provider: "google",
      ownerUserId: u.id,
      projectId: p?.id ?? null,
      accountEmail: t.email,
      refreshToken: seal(t.refreshToken),
      accessToken: seal(t.accessToken),
      accessExpiresAt: new Date(Date.now() + t.expiresIn * 1000),
      accountSub: t.sub,
      folderId,
      status: "ok",
    }).returning({ id: storageConnection.id });
    // the same Google account connected again (e.g. after access was removed): its new token reads the files the app
    // stored before (drive.file follows the account), so they move to the new connection
    if (p && t.sub) {
      const earlier = await tx
        .select({ id: storageConnection.id })
        .from(storageConnection)
        .where(and(eq(storageConnection.projectId, p.id), eq(storageConnection.accountSub, t.sub), ne(storageConnection.id, made.id)));
      if (earlier.length) await tx.update(storedFile).set({ connectionId: made.id }).where(inArray(storedFile.connectionId, earlier.map((e) => e.id)));
    }
  });
  return { redirect: backTo(purpose) };
}

/**
 * 「연결 끊기」: a personal connection by its owner; the row is retired. Google's grant is NOT revoked: a revoke ends
 * every token of the app for that Google account, project storage connections included (spec 4.3: a personal
 * disconnect never breaks a project). People remove the app's access in their Google account settings.
 */
export async function disconnect(db: DB, u: SessionUser, connectionId: string): Promise<void> {
  const [c] = await db
    .select()
    .from(storageConnection)
    .where(and(eq(storageConnection.id, connectionId), eq(storageConnection.ownerUserId, u.id), isNull(storageConnection.projectId), ne(storageConnection.status, "retired")))
    .limit(1);
  if (!c) throw new AppError("NOT_FOUND", "저장소 연결을 찾을 수 없어요");
  await db.update(storageConnection).set({ status: "retired" }).where(eq(storageConnection.id, c.id));
}
