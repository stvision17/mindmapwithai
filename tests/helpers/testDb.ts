import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import path from "node:path";
import * as schema from "@/server/db/schema";
import type { DB } from "@/server/db/client";

/** One migrated data dir per test file (module scope): loading it is ~4x faster than migrating again. */
let template: Promise<Blob | File> | null = null;

async function migratedDump(): Promise<Blob | File> {
  const base = new PGlite();
  await migrate(drizzle(base), { migrationsFolder: path.resolve(process.cwd(), "drizzle") });
  const dump = await base.dumpDataDir("none");
  await base.close();
  return dump;
}

export async function createTestDb(): Promise<DB> {
  template ??= migratedDump();
  const db = drizzle(new PGlite({ loadDataDir: await template }), { schema });
  return db as unknown as DB;
}
