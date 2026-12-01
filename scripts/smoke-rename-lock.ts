/**
 * Real-Postgres smoke test for speaker rename vs final report save (RUNBOOK §14), which vitest only runs on PGlite.
 * renameSpeakersInReport holds the meeting_report row lock (select … for update) while it rewrites the report;
 * saveFinal's upsert (ON CONFLICT DO UPDATE) takes the same lock. Without it, a rename that read the old final report
 * could write a renamed copy of it over a newer saved one (lost update).
 *
 * Starts a throwaway embedded Postgres (runtime/smoke-rename-pg, port 54340), applies the migrations and seeds one
 * meeting with 화자1 mapped to 김철수. A test-only BEFORE UPDATE trigger on meeting_report sleeps a random 20–60 ms, so
 * whichever writer gets the row first holds its lock long enough for the other to queue on it. Each run fires, on
 * separate pool connections, the final pass (saveFinal then its own renameSpeakersInReport, as generateFinalReport
 * does) and a user rename (renameSpeakersInReport), in both orders, RUNS times each with small random delays. The
 * user rename runs on its own pool with test-only latency before its update (without the row lock this loses the
 * new report in some runs; checked by hand by dropping `.for("update")`). Passes when every run ends with the new report (its hash, with 화자1 → 김철수) and lock waits were actually seen
 * in both orders.
 *
 *   npx tsx scripts/smoke-rename-lock.ts
 */
import fs from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import EmbeddedPostgres from "embedded-postgres";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import * as schema from "../src/server/db/schema";
import { createPool, type DB } from "../src/server/db/client";
import { renameSpeakersInReport } from "../src/server/meetings/speakers";
import { saveFinal } from "../src/server/meetings/ai";
import type { MeetingReport } from "../src/server/meetings/types";

const PORT = 54340;
const DIR = path.resolve(process.cwd(), "runtime/smoke-rename-pg");
const RUNS = 25;
const pgCtl = () => path.resolve(process.cwd(), "node_modules/@embedded-postgres/windows-x64/native/bin/pg_ctl.exe");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rand = (lo: number, hi: number) => lo + Math.floor(Math.random() * (hi - lo + 1));

const report = (tag: string): MeetingReport => ({
  summary: [`화자1 ${tag} 요약`],
  decisions: [`화자1 ${tag} 결정`],
  todos: [{ task: `화자1 ${tag} 할일`, owner: "화자1" }],
});
const renamed = (r: MeetingReport): MeetingReport => JSON.parse(JSON.stringify(r).replaceAll("화자1", "김철수"));
/** JSON with sorted keys: jsonb does not keep key order. */
const canon = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x);

async function main() {
  await fs.rm(DIR, { recursive: true, force: true });
  const pg = new EmbeddedPostgres({ databaseDir: DIR, user: "postgres", password: "postgres", port: PORT, persistent: false });
  await pg.initialise();
  if (process.platform === "win32") {
    execFileSync(pgCtl(), ["start", "-w", "-D", DIR, "-o", `-p ${PORT}`, "-l", path.join(DIR, "server.log")], { stdio: "ignore" });
  } else {
    await pg.start();
  }
  const pool = createPool(`postgres://postgres:postgres@localhost:${PORT}/postgres`);
  let slowPool: ReturnType<typeof createPool> | undefined;
  try {
    await migrate(drizzle(pool), { migrationsFolder: path.resolve(process.cwd(), "drizzle") });
    const db = drizzle(pool, { schema }) as unknown as DB;
    // the user rename runs on its own pool with test-only latency before its `update meeting_report` (a slow app↔DB
    // link between its read and its write), so the other writer gets a real chance to land in between
    slowPool = createPool(`postgres://postgres:postgres@localhost:${PORT}/postgres`);
    slowPool.on("connect", (c) => {
      const q = c.query.bind(c) as (...a: unknown[]) => unknown;
      (c as unknown as { query: (...a: unknown[]) => unknown }).query = (...a: unknown[]) => {
        const cfg = a[0] as string | { text?: string };
        const text = typeof cfg === "string" ? cfg : cfg?.text ?? "";
        if (typeof a[a.length - 1] !== "function" && /^update "meeting_report"/i.test(text)) {
          return sleep(rand(10, 40)).then(() => q(...a));
        }
        return q(...a);
      };
    });
    const userDb = drizzle(slowPool, { schema }) as unknown as DB;
    // test-only: widen the window in which the row lock is held by whichever writer updates first
    await pool.query(`
      create function smoke_slow_update() returns trigger language plpgsql as $$
      begin perform pg_sleep(0.02 + random() * 0.04); return new; end $$;
      create trigger smoke_slow_update before update on meeting_report for each row execute function smoke_slow_update();
    `);

    const userId = crypto.randomUUID();
    await db.insert(schema.user).values({
      id: userId, name: "smoke", email: "smoke@users.mindmap.local", username: "smoke_rename", role: "admin", status: "active",
    });
    const [proj] = await db.insert(schema.project).values({ name: "smoke", createdBy: userId }).returning();
    const [m] = await db.insert(schema.meeting).values({
      projectId: proj.id, createdBy: userId, title: "smoke", source: "live", status: "done", limitSec: 3600,
    }).returning();
    const [kim] = await db.insert(schema.meetingAttendee).values({ meetingId: m.id, name: "김철수" }).returning();
    await db.update(schema.meeting).set({ speakerMap: { "0": kim.id } }).where(eq(schema.meeting.id, m.id));
    const interim = report("중간");

    // lock waiters on this database, sampled while a run is in flight
    let sampling = false;
    let waitSeen = false;
    const sampler = async () => {
      while (sampling) {
        const r = await pool.query(
          "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
        );
        if (r.rows[0].n > 0) waitSeen = true;
        await sleep(2);
      }
    };

    const failures: string[] = [];
    const waits = { renameFirst: 0, saveFirst: 0 };
    for (const order of ["renameFirst", "saveFirst"] as const) {
      for (let i = 0; i < RUNS; i++) {
        const oldR = report(`옛${i}`);
        const newR = report(`새${i}`);
        const hash = `${order}-${i}`;
        await db.insert(schema.meetingReport).values({ meetingId: m.id, interim, final: oldR, finalHash: "old" })
          .onConflictDoUpdate({ target: schema.meetingReport.meetingId, set: { interim, final: oldR, finalHash: "old", review: [] } });

        // the final pass as generateFinalReport runs it: save, then rename names saved meanwhile
        const finalPass = async () => {
          await saveFinal(db, m.id, newR, [], hash);
          await renameSpeakersInReport(db, m.id);
        };
        waitSeen = false;
        sampling = true;
        const sampling$ = sampler();
        try {
          if (order === "renameFirst") {
            // the user rename takes the lock first; the final save fires on another connection while it is held
            let pass: Promise<void> | undefined;
            await renameSpeakersInReport(userDb, m.id, {
              afterRead: () => {
                pass = sleep(rand(0, 5)).then(finalPass);
              },
            });
            await pass;
          } else {
            // the final save takes the lock first (its upsert sleeps in the trigger); the user rename queues on it
            const pass = finalPass();
            await sleep(rand(2, 12));
            await Promise.all([pass, renameSpeakersInReport(userDb, m.id)]);
          }
        } finally {
          sampling = false;
          await sampling$;
        }
        if (waitSeen) waits[order]++;

        const [row] = await db.select().from(schema.meetingReport).where(eq(schema.meetingReport.meetingId, m.id));
        const want = renamed(newR);
        if (row.finalHash !== hash || canon(row.final) !== canon(want)) {
          failures.push(`${order}#${i}: hash ${row.finalHash}, final ${JSON.stringify(row.final)}`);
        } else if (canon(row.interim) !== canon(renamed(interim))) {
          failures.push(`${order}#${i}: interim ${JSON.stringify(row.interim)}`);
        }
        await sleep(rand(0, 5));
      }
    }

    for (const f of failures.slice(0, 5)) console.log(`lost update: ${f}`);
    const stats = `${RUNS} runs per order; lock waits seen rename-first ${waits.renameFirst}/${RUNS}, save-first ${waits.saveFirst}/${RUNS}; bad runs ${failures.length}`;
    const ok = failures.length === 0 && waits.renameFirst > 0 && waits.saveFirst > 0;
    console.log(
      ok
        ? `SMOKE OK: new final report kept and renamed in every run (${stats})`
        : `SMOKE FAIL: ${failures.length ? "final report lost or not renamed" : "no lock contention seen, test did not exercise the race"} (${stats})`,
    );
    process.exitCode = ok ? 0 : 1;
  } finally {
    await slowPool?.end();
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
