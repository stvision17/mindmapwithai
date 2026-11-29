/**
 * Real-Postgres smoke test for the mail outbox claim (FOR UPDATE SKIP LOCKED + lease), which vitest only runs on
 * PGlite. Starts a throwaway embedded Postgres (runtime/smoke-mail-pg, port 54339), applies the migrations, queues
 * 30 mails and runs two outbox passes at the same time with slow stub transports (nothing is sent anywhere).
 * Passes when every row is sent exactly once and both passes got work.
 *
 *   npx tsx scripts/smoke-mail-claim.ts
 */
import fs from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import EmbeddedPostgres from "embedded-postgres";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import * as schema from "../src/server/db/schema";
import { createPool, type DB } from "../src/server/db/client";
import { runOutboxOnce } from "../src/server/mail/outbox";
import type { MailTransport } from "../src/server/mail/config";

const PORT = 54339;
const DIR = path.resolve(process.cwd(), "runtime/smoke-mail-pg");
const ROWS = 30;
const pgCtl = () => path.resolve(process.cwd(), "node_modules/@embedded-postgres/windows-x64/native/bin/pg_ctl.exe");

async function main() {
  // stub transports only: mailConfig() needs these to be "on"; no connection is ever made
  process.env.SMTP_HOST = "smtp.invalid";
  process.env.MAIL_FROM = "smoke@example.test";
  delete process.env.MAIL_FAKE;

  await fs.rm(DIR, { recursive: true, force: true });
  const pg = new EmbeddedPostgres({ databaseDir: DIR, user: "postgres", password: "postgres", port: PORT, persistent: false });
  await pg.initialise();
  if (process.platform === "win32") {
    execFileSync(pgCtl(), ["start", "-w", "-D", DIR, "-o", `-p ${PORT}`, "-l", path.join(DIR, "server.log")], { stdio: "ignore" });
  } else {
    await pg.start();
  }
  const pool = createPool(`postgres://postgres:postgres@localhost:${PORT}/postgres`);
  try {
    await migrate(drizzle(pool), { migrationsFolder: path.resolve(process.cwd(), "drizzle") });
    const db = drizzle(pool, { schema }) as unknown as DB;
    const id = crypto.randomUUID();
    await db.insert(schema.user).values({
      id, name: "smoke", email: "smoke@users.mindmap.local", username: "smoke_admin", role: "admin", status: "active",
      contactEmail: "smoke-admin@example.test",
    });
    const now = new Date();
    for (let i = 0; i < ROWS; i++) {
      await db.insert(schema.mailOutbox).values({
        kind: "signup", userId: id, toAddr: "smoke-admin@example.test", subject: `row ${i}`, text: "t", html: "h",
        dedupeKey: `smoke:${i}`, nextAt: now, createdAt: now,
      });
    }
    const seen: string[] = [];
    const slow = (): MailTransport => ({
      async sendMail(m) {
        await new Promise((r) => setTimeout(r, 30));
        seen.push(m.subject);
      },
    });
    const [a, b] = await Promise.all([runOutboxOnce(db, slow()), runOutboxOnce(db, slow())]);
    const rest = await runOutboxOnce(db, slow()); // anything neither pass claimed (should be none left)
    const sentRows = (await db.select().from(schema.mailOutbox)).filter((r) => r.status === "sent").length;
    const unique = new Set(seen).size;
    console.log(`pass A sent ${a.sent}, pass B sent ${b.sent}, after: ${rest.sent}; sends ${seen.length}, distinct ${unique}, rows sent ${sentRows}`);
    const ok = seen.length === ROWS && unique === ROWS && sentRows === ROWS && a.sent > 0 && b.sent > 0;
    console.log(ok ? "SMOKE OK: no row sent twice, both passes got work" : "SMOKE FAILED");
    process.exitCode = ok ? 0 : 1;
  } finally {
    await pool.end();
    if (process.platform === "win32") {
      try {
        execFileSync(pgCtl(), ["stop", "-m", "fast", "-w", "-D", DIR], { stdio: "ignore" });
      } catch {
        /* already stopped */
      }
    } else {
      await pg.stop();
    }
    await fs.rm(DIR, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
