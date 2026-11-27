import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as schema from "./schema";

/** Works for both node-postgres (prod) and PGlite (tests). */
export type DB = PgDatabase<PgQueryResultHKT, typeof schema>;

export function createDb(url: string | undefined = process.env.DATABASE_URL): DB {
  if (!url) throw new Error("DATABASE_URL is not set");
  return drizzle(new Pool({ connectionString: url }), { schema }) as unknown as DB;
}

export { schema };
