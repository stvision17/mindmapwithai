import path from "node:path";
import { randomBytes } from "node:crypto";
import { config as loadEnv } from "dotenv";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "../src/server/db/schema";
import { createPool, type DB } from "../src/server/db/client";
import { createAuth } from "../src/server/auth/auth";
import { createActiveUser } from "../src/server/services/accounts";
import { issueToken } from "../src/server/services/apiTokens";

loadEnv({ path: path.resolve(process.cwd(), process.env.ENV_FILE ?? ".env") });

const USERNAME = "claude";

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const pool = createPool(process.env.DATABASE_URL);
  try {
    const db = drizzle(pool, { schema }) as unknown as DB;
    const [existing] = await db
      .select({ id: schema.user.id, status: schema.user.status })
      .from(schema.user)
      .where(eq(schema.user.username, USERNAME))
      .limit(1);
    let userId: string;
    if (existing) {
      if (existing.status !== "active") throw new Error(`'${USERNAME}' 계정이 활성 상태가 아닙니다`);
      userId = existing.id;
      console.log(`기존 '${USERNAME}' 계정을 사용합니다 (${userId})`);
    } else {
      // Random password that is never printed or stored: the bot signs in only through its token.
      const password = randomBytes(32).toString("base64url");
      const r = await createActiveUser(db, createAuth(db), { username: USERNAME, nickname: "Claude", password }, { role: "user" });
      userId = r.userId;
      console.log(`'${USERNAME}' 계정을 만들었습니다 (${userId})`);
    }
    const { token } = await issueToken(db, userId, "Claude Code");
    console.log("\n토큰 (이번 한 번만 표시됩니다. 다시 볼 수 없으니 지금 안전한 곳에 보관하세요):\n");
    console.log(token);
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
