import { createHash, randomBytes } from "node:crypto";
import { and, count, desc, eq, isNull, lt, or } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { apiToken, user } from "@/server/db/schema";
import { AppError } from "@/server/errors";

export const MAX_TOKENS_PER_USER = 5;
const TOUCH_INTERVAL_MS = 60_000;
const PREFIX_LEN = 8;
/** "smm_" + 32 bytes base64url (43 chars). */
const TOKEN_LEN = 4 + 43;

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export interface TokenRow {
  id: string;
  name: string;
  prefix: string;
  createdAt: Date;
  lastUsedAt: Date | null;
}

/** The token is returned once; only its sha-256 hash is stored. */
export async function issueToken(db: DB, userId: string, name: string): Promise<{ id: string; token: string }> {
  const label = typeof name === "string" ? name.trim() : "";
  if (!label || label.length > 60) throw new AppError("VALIDATION", "토큰 이름을 1~60자로 입력하세요");
  const token = `smm_${randomBytes(32).toString("base64url")}`;
  const id = await db.transaction(async (tx) => {
    // Serialise per user so concurrent requests cannot exceed the cap.
    await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for("update");
    const [{ n }] = await tx.select({ n: count() }).from(apiToken).where(eq(apiToken.userId, userId));
    if (n >= MAX_TOKENS_PER_USER) {
      throw new AppError("LIMIT", `토큰은 최대 ${MAX_TOKENS_PER_USER}개까지 만들 수 있어요`);
    }
    const [row] = await tx
      .insert(apiToken)
      .values({ userId, name: label, tokenHash: hashToken(token), prefix: token.slice(0, PREFIX_LEN) })
      .returning({ id: apiToken.id });
    return row.id;
  });
  return { id, token };
}

export async function listTokens(db: DB, userId: string): Promise<TokenRow[]> {
  return db
    .select({
      id: apiToken.id,
      name: apiToken.name,
      prefix: apiToken.prefix,
      createdAt: apiToken.createdAt,
      lastUsedAt: apiToken.lastUsedAt,
    })
    .from(apiToken)
    .where(eq(apiToken.userId, userId))
    .orderBy(desc(apiToken.createdAt));
}

export async function deleteToken(db: DB, userId: string, id: string): Promise<void> {
  const res = await db
    .delete(apiToken)
    .where(and(eq(apiToken.id, id), eq(apiToken.userId, userId)))
    .returning({ id: apiToken.id });
  if (!res.length) throw new AppError("NOT_FOUND", "토큰을 찾을 수 없습니다");
}

/** Looks the token up by hash on every call (no cache) so revocation and bans take effect at once. */
export async function resolveToken(db: DB, token: string): Promise<{ tokenId: string; userId: string } | null> {
  if (typeof token !== "string" || !token.startsWith("smm_") || token.length !== TOKEN_LEN) return null;
  const [row] = await db
    .select({
      tokenId: apiToken.id,
      userId: apiToken.userId,
      lastUsedAt: apiToken.lastUsedAt,
      status: user.status,
      banned: user.banned,
      mustChangePassword: user.mustChangePassword,
    })
    .from(apiToken)
    .innerJoin(user, eq(user.id, apiToken.userId))
    .where(eq(apiToken.tokenHash, hashToken(token)))
    .limit(1);
  if (!row || row.status !== "active" || row.banned || row.mustChangePassword) return null;
  const cutoff = new Date(Date.now() - TOUCH_INTERVAL_MS);
  if (!row.lastUsedAt || row.lastUsedAt < cutoff) {
    await db
      .update(apiToken)
      .set({ lastUsedAt: new Date() })
      .where(and(eq(apiToken.id, row.tokenId), or(isNull(apiToken.lastUsedAt), lt(apiToken.lastUsedAt, cutoff))));
  }
  return { tokenId: row.tokenId, userId: row.userId };
}
