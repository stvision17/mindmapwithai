import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { map, mapMember, meeting, project } from "@/server/db/schema";
import { listMaps } from "@/server/services/maps";
import { pendingUploadMeetings, withMeetings } from "@/server/meetings/listing";
import type { Runtime } from "@/server/runtime";
import { createTestDb } from "../helpers/testDb";
import { createMapRow, createProjectFor, createUser } from "../helpers/fixtures";
import { meetingFixture, meetingSession, newMeeting } from "../helpers/meetings";

let flagOn = true;
vi.mock("@/server/meetings/flag", () => ({ meetingsEnabled: () => flagOn }));

let db: DB;
beforeEach(async () => {
  flagOn = true;
  db = await createTestDb();
});

// a new meeting has no map until it starts: give it one in its own project
const mapIdOf = async (id: string) => {
  const [m] = await db.select().from(meeting).where(eq(meeting.id, id));
  const row = await createMapRow(db, m.projectId, m.createdBy!, "회의 맵");
  await db.update(meeting).set({ mapId: row.id }).where(eq(meeting.id, id));
  return row.id;
};
const list = (userId: string, projectId?: string) =>
  listMaps(db, userId, { sort: "updated" }).then((maps) => withMeetings(db, userId, maps, { projectId }));

describe("withMeetings", () => {
  it("a project member sees 🎙 on the meeting's map", async () => {
    const { owner, viewer, projectId } = await meetingFixture(db);
    const id = await newMeeting(db, owner, projectId, { status: "done" });
    const mapId = await mapIdOf(id);
    const got = await list(viewer.id);
    expect(got.maps.find((m) => m.id === mapId)!.meeting).toEqual({ id, status: "done" });
    expect(got.meetingOnly).toEqual([]);
  });

  it("a map-only member sees the map without 🎙", async () => {
    const { owner, projectId } = await meetingFixture(db);
    const id = await newMeeting(db, owner, projectId, { status: "done" });
    const mapId = await mapIdOf(id);
    const guest = await createUser(db, { username: "guest" });
    await db.insert(mapMember).values({ mapId, userId: guest.id, role: "viewer" });
    const got = await list(guest.id);
    expect(got.maps.find((m) => m.id === mapId)!.meeting).toBeUndefined();
    expect(got.meetingOnly).toEqual([]);
  });

  it("a meeting without a map is a meeting-only row", async () => {
    const { owner, viewer, projectId } = await meetingFixture(db);
    const id = await newMeeting(db, owner, projectId, { title: "맵 없는 회의", status: "done" });
    await db.update(meeting).set({ mapId: null }).where(eq(meeting.id, id));
    const got = await list(viewer.id);
    expect(got.meetingOnly).toHaveLength(1);
    expect(got.meetingOnly[0]).toMatchObject({ id, title: "맵 없는 회의", status: "done", projectId, projectName: "P", isPersonal: false });
  });

  it("a meeting whose map moved to another project the viewer can't see is a meeting-only row", async () => {
    const { owner, viewer, projectId } = await meetingFixture(db);
    const id = await newMeeting(db, owner, projectId);
    const other = await createProjectFor(db, owner.id, "다른 곳");
    await db.update(map).set({ projectId: other.id }).where(eq(map.id, await mapIdOf(id)));
    const got = await list(viewer.id);
    expect(got.meetingOnly.map((r) => [r.id, r.projectId])).toEqual([[id, projectId]]);
  });

  it("deleted meetings never show", async () => {
    const { owner, viewer, projectId } = await meetingFixture(db);
    const id = await newMeeting(db, owner, projectId);
    const mapId = await mapIdOf(id);
    await db.update(meeting).set({ deletedAt: new Date() }).where(eq(meeting.id, id));
    const got = await list(viewer.id);
    expect(got.maps.find((m) => m.id === mapId)!.meeting).toBeUndefined();
    expect(got.meetingOnly).toEqual([]);
  });

  it("projectId option filters meeting-only rows", async () => {
    const { owner, projectId } = await meetingFixture(db);
    const other = await createProjectFor(db, owner.id, "다른 곳");
    for (const p of [projectId, other.id]) {
      const id = await newMeeting(db, owner, p);
      await db.update(meeting).set({ mapId: null }).where(eq(meeting.id, id));
    }
    expect((await list(owner.id)).meetingOnly).toHaveLength(2);
    expect((await list(owner.id, other.id)).meetingOnly.map((r) => r.projectId)).toEqual([other.id]);
  });

  it("flag off: nothing added", async () => {
    const { owner, projectId } = await meetingFixture(db);
    const id = await newMeeting(db, owner, projectId);
    const mapId = await mapIdOf(id);
    await newMeeting(db, owner, projectId).then((x) => db.update(meeting).set({ mapId: null }).where(eq(meeting.id, x)));
    flagOn = false;
    const got = await list(owner.id);
    expect(got.maps.find((m) => m.id === mapId)!.meeting).toBeUndefined();
    expect(got.meetingOnly).toEqual([]);
  });

  it("a map moved to another project the viewer is also in is not a meeting-only row", async () => {
    const { owner, projectId } = await meetingFixture(db);
    const b = await createProjectFor(db, owner.id, "B");
    const id = await newMeeting(db, owner, projectId);
    await db.update(map).set({ projectId: b.id }).where(eq(map.id, await mapIdOf(id)));
    const maps = (await listMaps(db, owner.id, { sort: "updated", projectId })).filter((m) => m.projectId === projectId);
    expect((await withMeetings(db, owner.id, maps, { projectId })).meetingOnly).toEqual([]);
  });

  it("a visible map left out of a filtered input gives no row", async () => {
    const { owner, projectId } = await meetingFixture(db);
    await mapIdOf(await newMeeting(db, owner, projectId));
    expect((await withMeetings(db, owner.id, [])).meetingOnly).toEqual([]);
  });

  it("an admin outside the project sees the badge and the mapless meeting", async () => {
    const { owner, projectId } = await meetingFixture(db);
    const withMap = await newMeeting(db, owner, projectId);
    const mapId = await mapIdOf(withMap);
    const bare = await newMeeting(db, owner, projectId, { title: "맵 없음" });
    await db.update(meeting).set({ mapId: null }).where(eq(meeting.id, bare));
    const admin = await createUser(db, { username: "adm", role: "admin" });
    const got = await list(admin.id);
    expect(got.maps.find((m) => m.id === mapId)!.meeting?.id).toBe(withMap);
    expect(got.meetingOnly.map((r) => r.id)).toEqual([bare]);
  });

  it("meetings of a deleted project give neither", async () => {
    const { owner, projectId } = await meetingFixture(db);
    const mapId = await mapIdOf(await newMeeting(db, owner, projectId));
    const bare = await newMeeting(db, owner, projectId);
    await db.update(meeting).set({ mapId: null }).where(eq(meeting.id, bare));
    const maps = await listMaps(db, owner.id, { sort: "updated" });
    await db.update(project).set({ deletedAt: new Date() }).where(eq(project.id, projectId));
    const got = await withMeetings(db, owner.id, maps);
    expect(got.maps.find((m) => m.id === mapId)!.meeting).toBeUndefined();
    expect(got.meetingOnly).toEqual([]);
  });

  it("a non-member gets no row for a mapless meeting", async () => {
    const { owner, projectId } = await meetingFixture(db);
    const id = await newMeeting(db, owner, projectId);
    await db.update(meeting).set({ mapId: null }).where(eq(meeting.id, id));
    const stranger = await createUser(db, { username: "stranger" });
    expect((await list(stranger.id)).meetingOnly).toEqual([]);
  });
});

describe("pendingUploadMeetings", () => {
  const rt = () => ({ db, meetingAudio: null }) as unknown as Runtime;

  it("one query over the given projects: members and admins see them, others don't", async () => {
    const { owner, viewer, projectId } = await meetingFixture(db);
    const other = await meetingFixture(db);
    const a = await newMeeting(db, owner, projectId);
    const b = await newMeeting(db, other.owner, other.projectId);
    const ids = async (u: Parameters<typeof pendingUploadMeetings>[1], p: string[]) => (await pendingUploadMeetings(rt(), u, p)).map((m) => m.id).sort();
    expect(await ids(viewer, [projectId, other.projectId])).toEqual([a]);
    expect(await ids(owner, [projectId])).toEqual([a]);
    const admin = { ...meetingSession(await createUser(db, { username: "adm", role: "admin" })), role: "admin" as const };
    expect(await ids(admin, [projectId, other.projectId])).toEqual([a, b].sort());
    expect(await ids(viewer, [])).toEqual([]);
    flagOn = false;
    expect(await ids(owner, [projectId])).toEqual([]);
  });
});
