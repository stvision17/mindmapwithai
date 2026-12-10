import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as schema from "./schema";

/** Works for both node-postgres (prod) and PGlite (tests). */
export type DB = PgDatabase<PgQueryResultHKT, typeof schema>;

/**
 * A pg Pool that survives a DB blip. pg-pool emits 'error' when an idle client dies
 * (DB restart, network drop); with no listener that is an unhandled 'error' event and the
 * whole process exits. The next query simply opens a fresh connection.
 */
export function createPool(url: string): Pool {
  // pg lets URL query params override `options` below, which would silently drop the UTC session
  if (/[?&]options=/.test(url)) throw new Error("DATABASE_URL must not set `options`: the app sets TimeZone=UTC itself");
  // Columns are `timestamp` (no zone) read and written as UTC; the session zone must be UTC too, or
  // `defaultNow()`/`now()` store the server's local wall time (KST here: +9h, e.g. a 15:12 meeting lands on tomorrow).
  const pool = new Pool({ connectionString: url, options: "-c TimeZone=UTC" });
  pool.on("error", (e) => console.error("[db] idle client error:", e instanceof Error ? e.message : e)); // message only: pg attaches the whole client
  // pg-pool removes its idle listener while a client is checked out (e.g. inside db.transaction);
  // a connection drop then emits 'error' on the client itself, which would be unhandled.
  pool.on("connect", (c) => c.on("error", (e) => console.error("[db] client error", e.message)));
  return pool;
}

export function createDb(url: string | undefined = process.env.DATABASE_URL): DB {
  if (!url) throw new Error("DATABASE_URL is not set");
  return drizzle(createPool(url), { schema }) as unknown as DB;
}

export { schema };
