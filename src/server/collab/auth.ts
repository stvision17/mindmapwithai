import { createHmac, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { map, user } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { can, getMapAccess } from "@/server/authz/permissions";
import type { Auth } from "@/server/auth/auth";

/** Collab tokens live 5 minutes; authorization is re-checked on every connection anyway. */
export const COLLAB_TOKEN_TTL_MS = 5 * 60_000;
const PURPOSE = "mindmap-collab-v1";
const DOC_NAME = /^map:([A-Za-z0-9_-]{1,64})$/;

const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64url");

function mac(secret: string, body: string): Buffer {
  return createHmac("sha256", secret).update(`${PURPOSE}.${body}`).digest();
}

function requireSecret(secret: string | undefined): string {
  if (!secret || secret.length < 16) throw new Error("collab token secret is not configured");
  return secret;
}

/** The secret Better Auth was configured with (same as BETTER_AUTH_SECRET in production). */
export function collabSecret(auth: Auth): string {
  return requireSecret(auth.options.secret ?? process.env.BETTER_AUTH_SECRET);
}

/** `<base64url(payload)>.<base64url(hmac)>`, payload `{ u: userId, exp: ms }`. */
export function signCollabToken(secret: string, userId: string, now = Date.now()): string {
  const body = b64(JSON.stringify({ u: userId, exp: now + COLLAB_TOKEN_TTL_MS }));
  return `${body}.${b64(mac(requireSecret(secret), body))}`;
}

/** Returns the userId of a valid, unexpired token, or null. */
export function verifyCollabToken(secret: string, token: string, now = Date.now()): string | null {
  if (typeof token !== "string" || token.length > 1024) return null;
  const [body, sig, ...rest] = token.split(".");
  if (!body || !sig || rest.length) return null;
  const expected = mac(requireSecret(secret), body);
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { u?: unknown; exp?: unknown };
    if (typeof p.u !== "string" || !p.u || typeof p.exp !== "number" || p.exp <= now) return null;
    return p.u;
  } catch {
    return null;
  }
}

export function parseDocumentName(documentName: string): string | null {
  return DOC_NAME.exec(documentName)?.[1] ?? null;
}

export interface CollabIdentity {
  userId: string;
  readOnly: boolean;
  nickname: string;
  mapId: string;
  projectId: string;
}

/**
 * Authenticates one collab connection: verifies the signed token, then re-reads the user
 * (status, ban) and map access from the DB — a still-valid token of a banned or removed
 * user is refused.
 */
export async function authenticateCollab(
  db: DB,
  auth: Auth,
  input: { token: string; documentName: string },
): Promise<CollabIdentity> {
  const mapId = parseDocumentName(input?.documentName ?? "");
  if (!mapId) throw new AppError("FORBIDDEN", "잘못된 문서입니다");
  const userId = verifyCollabToken(collabSecret(auth), input?.token ?? "");
  if (!userId) throw new AppError("UNAUTHORIZED", "토큰이 유효하지 않습니다");

  const [u] = await db
    .select({ name: user.name, status: user.status, banned: user.banned, mustChangePassword: user.mustChangePassword })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  if (!u || u.status !== "active" || u.banned) throw new AppError("UNAUTHORIZED", "사용할 수 없는 계정입니다");
  // After an admin password reset the user must set a new password before editing again.
  if (u.mustChangePassword) throw new AppError("PASSWORD_CHANGE_REQUIRED", "비밀번호를 먼저 변경하세요");

  const access = await getMapAccess(db, userId, mapId);
  if (!access || !can(access, "view")) throw new AppError("FORBIDDEN", "권한이 없습니다");
  const [m] = await db.select({ projectId: map.projectId }).from(map).where(eq(map.id, mapId)).limit(1);
  if (!m) throw new AppError("FORBIDDEN", "권한이 없습니다");

  return { userId, readOnly: !can(access, "edit"), nickname: u.name, mapId, projectId: m.projectId };
}
