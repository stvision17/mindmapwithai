import path from "node:path";
import { config as loadEnv } from "dotenv";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "../src/server/db/schema";
import { createPool, type DB } from "../src/server/db/client";
import { createAuth, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "../src/server/auth/auth";
import { createActiveUser } from "../src/server/services/accounts";
import { readNewPassword } from "./readHidden";

loadEnv({ path: path.resolve(process.cwd(), process.env.ENV_FILE ?? ".env") });

async function main() {
  const [username, nickname] = process.argv.slice(2);
  if (!username || !nickname) {
    console.error("사용법: npm run create-admin -- <username> <nickname>");
    process.exit(1);
  }
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");

  const password = await readNewPassword(MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH);

  const pool = createPool(process.env.DATABASE_URL!);
  try {
    const db = drizzle(pool, { schema }) as unknown as DB;
    const r = await createActiveUser(db, createAuth(db), { username, nickname, password }, { role: "admin" });
    console.log(`관리자 계정을 만들었습니다: ${username} (${r.userId})`);
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
