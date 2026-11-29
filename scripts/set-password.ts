import path from "node:path";
import { config as loadEnv } from "dotenv";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "../src/server/db/schema";
import { account, apiToken, calendarFeed, session, user } from "../src/server/db/schema";
import { createPool, type DB } from "../src/server/db/client";
import { createAuth, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "../src/server/auth/auth";
import { readNewPassword } from "./readHidden";

loadEnv({ path: path.resolve(process.cwd(), process.env.ENV_FILE ?? ".env") });

/** Sets a user's password from the terminal (for when the master can't sign in). */
async function main() {
  const [username] = process.argv.slice(2);
  if (!username) {
    console.error("사용법: npm run set-password -- <username>");
    process.exit(1);
  }
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const pool = createPool(process.env.DATABASE_URL);
  try {
    const db = drizzle(pool, { schema }) as unknown as DB;
    const [u] = await db.select().from(user).where(eq(user.username, username.toLowerCase()));
    if (!u) throw new Error(`계정을 찾을 수 없습니다: ${username}`);
    console.log(`계정: ${u.username} / 역할: ${u.role} / 상태: ${u.status}${u.banned ? " / 차단됨" : ""}`);

    const password = await readNewPassword(MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH);
    const ctx = await createAuth(db).$context;
    const hash = await ctx.password.hash(password);
    const res = await db
      .update(account)
      .set({ password: hash })
      .where(and(eq(account.userId, u.id), eq(account.providerId, "credential")))
      .returning({ id: account.id });
    if (!res.length) throw new Error("비밀번호 계정을 찾을 수 없습니다");
    await db.update(user).set({ mustChangePassword: false }).where(eq(user.id, u.id));
    await db.delete(session).where(eq(session.userId, u.id));
    // Operator reset is account recovery: revoke API tokens and the calendar feed too.
    await db.delete(apiToken).where(eq(apiToken.userId, u.id));
    await db.delete(calendarFeed).where(eq(calendarFeed.userId, u.id));
    console.log("비밀번호를 바꿨습니다. 이 계정의 기존 로그인은 모두 끊겼습니다");
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
