import path from "node:path";
import { config as loadEnv } from "dotenv";
import { createPool } from "../src/server/db/client";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

const envFile = process.env.ENV_FILE ?? ".env";
loadEnv({ path: path.resolve(process.cwd(), envFile) });

/** Applies pending drizzle/ migrations to DATABASE_URL (from ENV_FILE, default .env). */
async function main() {
  if (!process.env.DATABASE_URL) throw new Error(`DATABASE_URL is not set (ENV_FILE=${envFile})`);
  const pool = createPool(process.env.DATABASE_URL);
  try {
    await migrate(drizzle(pool), { migrationsFolder: path.resolve(process.cwd(), "drizzle") });
    console.log(`마이그레이션 완료 (ENV_FILE=${envFile})`);
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
