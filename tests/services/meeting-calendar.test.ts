import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { meeting, project } from "@/server/db/schema";
import { listMeetingsForCalendar } from "@/server/meetings/service";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser } from "../helpers/fixtures";
import { meetingFixture, meetingSession, newMeeting } from "../helpers/meetings";

let db: DB;
beforeEach(async () => {
  db = await createTestDb();
});

const at = (id: string, v: { startedAt?: Date | null; createdAt?: Date }) => db.update(meeting).set(v).where(eq(meeting.id, id));

describe("listMeetingsForCalendar", () => {
  it("puts a meeting on its KST start day, or its creation day before it starts; members only", async () => {
    const { owner, viewer, projectId } = await meetingFixture(db);
    const started = await newMeeting(db, owner, projectId, { title: "시작함" });
    // 2026-12-09 23:30 UTC = 2026-12-10 08:30 KST
    await at(started, { startedAt: new Date("2026-12-09T23:30:00Z") });
    const notYet = await newMeeting(db, owner, projectId, { title: "아직" });
    await at(notYet, { startedAt: null, createdAt: new Date("2026-12-20T01:00:00Z") });
    const outside = await newMeeting(db, owner, projectId, { title: "범위밖" });
    await at(outside, { startedAt: new Date("2027-01-15T01:00:00Z") });

    const got = await listMeetingsForCalendar(db, viewer.id, "2026-12-01", "2026-12-31");
    expect(got.map((m) => [m.title, m.day])).toEqual([
      ["시작함", "2026-12-10"],
      ["아직", "2026-12-20"],
    ]);

    const stranger = meetingSession(await createUser(db, { username: "stranger" }));
    await createProjectFor(db, stranger.id, "남의 것");
    expect(await listMeetingsForCalendar(db, stranger.id, "2026-12-01", "2026-12-31")).toEqual([]);
  });

  it("skips deleted meetings and meetings of deleted projects", async () => {
    const { owner, projectId } = await meetingFixture(db);
    const gone = await newMeeting(db, owner, projectId, { title: "지운 회의" });
    await db.update(meeting).set({ deletedAt: new Date() }).where(eq(meeting.id, gone));
    const day = (await db.select({ c: meeting.createdAt }).from(meeting).where(eq(meeting.id, gone)))[0].c;
    const d = day.toISOString().slice(0, 7);
    expect(await listMeetingsForCalendar(db, owner.id, `${d}-01`, `${d}-28`)).toEqual([]);

    await newMeeting(db, owner, projectId, { title: "살아있음" });
    await db.update(project).set({ deletedAt: new Date() }).where(eq(project.id, projectId));
    expect(await listMeetingsForCalendar(db, owner.id, "2000-01-01", "2999-12-31")).toEqual([]);
  });
});
