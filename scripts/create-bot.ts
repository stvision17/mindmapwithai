import path from "node:path";
import { randomBytes } from "node:crypto";
import { config as loadEnv } from "dotenv";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "../src/server/db/schema";
import { createPool, type DB } from "../src/server/db/client";
import { createAuth } from "../src/server/auth/auth";
import { createActiveUser } from "../src/server/services/accounts";
import { assertBotReusable, BOT_USERNAME } from "../src/server/services/bot";
import { issueToken } from "../src/server/services/apiTokens";
import { isMaster } from "../src/server/authz/features";

loadEnv({ path: path.resolve(process.cwd(), process.env.ENV_FILE ?? ".env") });

const USERNAME = BOT_USERNAME;

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const pool = createPool(process.env.DATABASE_URL);
  try {
    const db = drizzle(pool, { schema }) as unknown as DB;
    const [existing] = await db
      .select({
        id: schema.user.id,
        status: schema.user.status,
        role: schema.user.role,
        banned: schema.user.banned,
        mustChangePassword: schema.user.mustChangePassword,
      })
      .from(schema.user)
      .where(eq(schema.user.username, USERNAME))
      .limit(1);
    let userId: string;
    if (existing) {
      assertBotReusable({ ...existing, isMaster: await isMaster(db, existing.id) }, process.argv.includes("--reuse"));
      userId = existing.id;
      console.log(`기존 '${USERNAME}' 계정을 사용합니다 (${userId})`);
    } else {
      // Random password that is never printed or stored: the bot signs in only through its token.
      const password = randomBytes(32).toString("base64url");
      const r = await createActiveUser(db, createAuth(db), { username: USERNAME, nickname: "Claude", password }, { role: "user" });
      userId = r.userId;
      console.log(`'${USERNAME}' 계정을 만들었습니다 (${userId})`);
    }
    let token: string;
    try {
      ({ token } = await issueToken(db, userId, "Claude Code"));
    } catch (e) {
      if ((e as { code?: string })?.code === "LIMIT") {
        throw new Error("이 계정에는 이미 토큰이 5개 있습니다. 설정에서 오래된 토큰을 먼저 삭제하세요");
      }
      throw e;
    }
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
