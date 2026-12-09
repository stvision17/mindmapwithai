// The server runs in KST: Dates must reach the DB as UTC instants, not Node-local wall time.
process.env.TZ = "Asia/Seoul";

import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { meeting } from "@/server/db/schema";
import { listMeetingsForCalendar } from "@/server/meetings/service";
import { monthGrid } from "@/lib/calendar";
import { createTestDb } from "../helpers/testDb";
import { meetingFixture, newMeeting } from "../helpers/meetings";
// node-postgres (production) turns a bare Date param into Node-local wall time with an offset that a
// `timestamp` column ignores; PGlite (tests) sends ISO UTC. So the guard here: no Date reaches the driver.
// @ts-expect-error -- pg ships no types for its internals
import pgUtils from "pg/lib/utils.js";

let db: DB;
beforeEach(async () => {
  db = await createTestDb();
});

describe("listMeetingsForCalendar range (KST process)", () => {
  it("(why) node-postgres sends a bare Date as local time", () => {
    expect((pgUtils as { prepareValue: (v: unknown) => unknown }).prepareValue(new Date("2026-11-28T15:00:00Z"))).toBe("2026-11-29T00:00:00.000+09:00");
  });

  it("keeps 00:30 KST on the first grid day and 23:30 KST on the last; drops 05:00 KST the day after", async () => {
    expect(new Date(0).getTimezoneOffset()).toBe(-540); // really running in KST
    const { owner, projectId } = await meetingFixture(db);
    const { from, to } = monthGrid("2026-12");
    const kst = (day: string, hm: string) => new Date(`${day}T${hm}:00+09:00`);
    const after = new Date(Date.parse(`${to}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    for (const [title, startedAt] of [
      ["첫날 새벽", kst(from, "00:30")],
      ["끝날 밤", kst(to, "23:30")],
      ["다음날 아침", kst(after, "05:00")],
    ] as const) {
      const id = await newMeeting(db, owner, projectId, { title });
      await db.update(meeting).set({ startedAt }).where(eq(meeting.id, id));
    }
    const client = (db as unknown as { $client: { query: (q: unknown, p?: unknown[], ...rest: unknown[]) => Promise<unknown> } }).$client;
    const query = client.query.bind(client);
    const params: unknown[] = [];
    client.query = (q: unknown, p?: unknown[], ...rest: unknown[]) => {
      params.push(...(p ?? []));
      return query(q, p, ...rest);
    };
    const got = await listMeetingsForCalendar(db, owner.id, from, to);
    client.query = query;
    expect(params.filter((v) => v instanceof Date)).toEqual([]);
    expect(got.map((m) => [m.title, m.day])).toEqual([
      ["첫날 새벽", from],
      ["끝날 밤", to],
    ]);
  });
});
