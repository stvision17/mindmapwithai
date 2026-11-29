import fs from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import EmbeddedPostgres from "embedded-postgres";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import * as schema from "@/server/db/schema";
import { createPool, type DB } from "@/server/db/client";
import { seedUsers } from "./seed";

export const E2E_PG_PORT = 54329;
export const E2E_DB_NAME = "mindmap_e2e";
export const E2E_PG_DIR = path.resolve(process.cwd(), "runtime/e2e-pg");

/** pg_ctl shipped with the embedded-postgres platform package (Windows only). */
export function winPgCtl(): string {
  return path.resolve(
    process.cwd(),
    "node_modules/@embedded-postgres/windows-x64/native/bin/pg_ctl.exe",
  );
}

declare global {
  var __e2ePg: EmbeddedPostgres | undefined;
}

export default async function globalSetup() {
  await fs.rm(E2E_PG_DIR, { recursive: true, force: true });
  const pg = new EmbeddedPostgres({
    databaseDir: E2E_PG_DIR,
    user: "postgres",
    password: "postgres",
    port: E2E_PG_PORT,
    persistent: false,
  });
  await pg.initialise();
  if (process.platform === "win32") {
    // postgres.exe refuses to run with an administrator token (e.g. an elevated
    // shell); pg_ctl drops those privileges itself, so start/stop through it.
    execFileSync(
      winPgCtl(),
      ["start", "-w", "-D", E2E_PG_DIR, "-o", `-p ${E2E_PG_PORT}`, "-l", path.join(E2E_PG_DIR, "server.log")],
      { stdio: "ignore" },
    );
  } else {
    await pg.start();
  }
  try {
    const client = pg.getPgClient("postgres");
    await client.connect();
    await client.query(`CREATE DATABASE ${E2E_DB_NAME}`);
    await client.end();
    const pool = createPool(`postgres://postgres:postgres@localhost:${E2E_PG_PORT}/${E2E_DB_NAME}`);
    try {
      await migrate(drizzle(pool), { migrationsFolder: path.resolve(process.cwd(), "drizzle") });
      await seedUsers(drizzle(pool, { schema }) as unknown as DB);
      // meetings.spec records on several projects at once: room for parallel workers (default 3)
      await drizzle(pool).insert(schema.appSetting).values({ key: "meeting.maxConcurrent", value: 10 });
    } finally {
      await pool.end();
    }
  } catch (err) {
    // Don't leak a running Postgres if post-start setup fails.
    if (process.platform === "win32") {
      try {
        execFileSync(winPgCtl(), ["stop", "-m", "immediate", "-D", E2E_PG_DIR], { stdio: "ignore" });
      } catch {}
    } else {
      await pg.stop().catch(() => {});
    }
    throw err;
  }
  globalThis.__e2ePg = pg;
}
