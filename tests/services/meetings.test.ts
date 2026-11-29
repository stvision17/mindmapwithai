import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { meeting, meetingAttendee, meetingSegment, projectMember } from "@/server/db/schema";
import {
  createMeeting, deleteMeeting, getMeetingAccess, getMeetingDetail, listMeetings, meetingSettings, replaceFinalSegments, setStatus, monthlyMinutesUsed, setSpeakerNames,
} from "@/server/meetings/service";
import { setSetting } from "@/server/services/settings";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser } from "../helpers/fixtures";

let db: DB;
let projectId: string;
let owner: SessionUser, editor: SessionUser, viewer: SessionUser, stranger: SessionUser;

const mk = async (name: string): Promise<SessionUser> => {
  const u = await createUser(db, { username: `${name}_${Math.random().toString(36).slice(2, 7)}` });
  return { id: u.id, username: u.username!, nickname: u.name, role: "user", mustChangePassword: false, theme: "white" };
};
const input = (title = "회의") => ({ projectId, title, source: "live" as const, attendees: [{ name: "김" }, { name: "이" }] });

beforeEach(async () => {
  db = await createTestDb();
  owner = await mk("owner");
  editor = await mk("editor");
  viewer = await mk("viewer");
  stranger = await mk("stranger");
  projectId = (await createProjectFor(db, owner.id, "P")).id;
  await db.insert(projectMember).values([
    { projectId, userId: editor.id, role: "editor" },
    { projectId, userId: viewer.id, role: "viewer" },
  ]);
});

describe("meetings service", () => {
  it("owner and editor can create; viewer gets FORBIDDEN", async () => {
    await expect(createMeeting(db, owner, input())).resolves.toBeTruthy();
    await expect(createMeeting(db, editor, input())).resolves.toBeTruthy();
    await expect(createMeeting(db, viewer, input())).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(createMeeting(db, stranger, input())).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("non-member gets NOT_FOUND on getMeetingAccess", async () => {
    const m = await createMeeting(db, owner, input());
    await expect(getMeetingAccess(db, stranger, m.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await getMeetingAccess(db, viewer, m.id)).access).toBe("view");
    expect((await getMeetingAccess(db, editor, m.id)).access).toBe("manage");
  });

  it("new meeting has limitSec 3600 and status ready", async () => {
    const m = await createMeeting(db, owner, input());
    expect(m.limitSec).toBe(3600);
    expect(m.status).toBe("ready");
    expect(m.mapId).toBeNull();
    expect((await meetingSettings(db)).maxConcurrent).toBe(3);
  });

  it("setSpeakerNames rejects attendee from another meeting", async () => {
    const a = await createMeeting(db, owner, input());
    const b = await createMeeting(db, owner, input());
    const [other] = await db.select().from(meetingAttendee).where(eq(meetingAttendee.meetingId, b.id));
    await expect(setSpeakerNames(db, owner, a.id, [{ speaker: 0, attendeeId: other.id }])).rejects.toMatchObject({
      code: "VALIDATION",
    });
  });

  it("two speakers can map to one attendee", async () => {
    const a = await createMeeting(db, owner, input());
    const [first] = await db.select().from(meetingAttendee).where(eq(meetingAttendee.meetingId, a.id));
    await setSpeakerNames(db, owner, a.id, [
      { speaker: 0, attendeeId: first.id },
      { speaker: 2, attendeeId: first.id },
    ]);
    const [row] = await db.select().from(meeting).where(eq(meeting.id, a.id));
    expect(row.speakerMap).toEqual({ "0": first.id, "2": first.id });
  });

  it("monthlyMinutesUsed sums only this month and this user", async () => {
    const now = new Date(2026, 10, 15);
    const mine1 = await createMeeting(db, owner, input());
    const mine2 = await createMeeting(db, owner, input());
    const old = await createMeeting(db, owner, input());
    const theirs = await createMeeting(db, editor, input());
    const set = (id: string, durationMs: number, createdAt: Date) =>
      db.update(meeting).set({ durationMs, createdAt }).where(eq(meeting.id, id));
    await set(mine1.id, 10 * 60000, new Date(2026, 10, 2));
    await set(mine2.id, 5 * 60000, new Date(2026, 10, 14));
    await set(old.id, 99 * 60000, new Date(2026, 9, 30));
    await set(theirs.id, 77 * 60000, new Date(2026, 10, 3));
    expect(await monthlyMinutesUsed(db, owner.id, now)).toBe(15);
  });

  it("list excludes soft-deleted", async () => {
    const a = await createMeeting(db, owner, input("A"));
    const b = await createMeeting(db, owner, input("B"));
    await deleteMeeting(db, owner, b.id);
    const list = await listMeetings(db, viewer, projectId);
    expect(list.map((m) => m.id)).toEqual([a.id]);
    await expect(listMeetings(db, stranger, projectId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("replacing final segments clears speakerMap and does not duplicate", async () => {
    const a = await createMeeting(db, owner, input());
    const [first] = await db.select().from(meetingAttendee).where(eq(meetingAttendee.meetingId, a.id));
    await setSpeakerNames(db, owner, a.id, [{ speaker: 0, attendeeId: first.id }]);
    const segs = [{ startMs: 0, endMs: 1000, text: "a", speaker: 0 }, { startMs: 1000, endMs: 2000, text: "b", speaker: 1 }];
    await replaceFinalSegments(db, a.id, segs);
    await replaceFinalSegments(db, a.id, segs);
    const rows = await db.select().from(meetingSegment).where(eq(meetingSegment.meetingId, a.id));
    expect(rows.filter((r) => r.kind === "final")).toHaveLength(2);
    const [row] = await db.select().from(meeting).where(eq(meeting.id, a.id));
    expect(row.speakerMap).toEqual({});
  });

  it("meeting detail carries the transcript: live lines until the final pass, then only the final ones", async () => {
    const a = await createMeeting(db, owner, input());
    expect((await getMeetingDetail(db, viewer, a.id)).segments).toEqual([]);
    await db.insert(meetingSegment).values([
      { meetingId: a.id, kind: "live", seq: 1, startMs: 1000, endMs: 2000, text: "둘" },
      { meetingId: a.id, kind: "live", seq: 0, startMs: 0, endMs: 1000, text: "하나" },
    ]);
    const live = (await getMeetingDetail(db, viewer, a.id)).segments;
    expect(live.map((g) => [g.kind, g.seq, g.text, g.speaker])).toEqual([["live", 0, "하나", null], ["live", 1, "둘", null]]);
    await replaceFinalSegments(db, a.id, [{ startMs: 0, endMs: 2000, text: "최종", speaker: 1 }]);
    const fin = (await getMeetingDetail(db, viewer, a.id)).segments;
    expect(fin).toEqual([{ id: expect.any(String), kind: "final", seq: 0, startMs: 0, endMs: 2000, text: "최종", speaker: 1 }]);
  });

  it("segment (meeting, kind, seq) is unique", async () => {
    const a = await createMeeting(db, owner, input());
    const v = { meetingId: a.id, kind: "live" as const, seq: 0, startMs: 0, endMs: 1, text: "x" };
    await db.insert(meetingSegment).values(v);
    await expect(db.insert(meetingSegment).values(v)).rejects.toThrow();
  });

  it("deleteMeeting refuses while recording", async () => {
    const a = await createMeeting(db, owner, input());
    await setStatus(db, a.id, "recording");
    await expect(deleteMeeting(db, owner, a.id)).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("meetingSettings clamps bad values", async () => {
    await setSetting(db, "meeting.maxMinutes", -5);
    await setSetting(db, "meeting.maxConcurrent", 999);
    await setSetting(db, "meeting.hardCapMinutes", "x");
    const s = await meetingSettings(db);
    expect([s.maxMinutes, s.maxConcurrent, s.hardCapMinutes]).toEqual([60, 10, 180]);
  });

  it("non-string projectId is VALIDATION", async () => {
    await expect(createMeeting(db, owner, { ...input(), projectId: 5 as unknown as string })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(listMeetings(db, owner, 5 as unknown as string)).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      createMeeting(db, owner, { ...input(), attendees: [{ userId: 5 as unknown as string, name: "x" }] }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
  });
});
