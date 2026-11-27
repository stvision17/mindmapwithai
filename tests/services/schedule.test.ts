import { beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "../helpers/testDb";
import type { DB } from "@/server/db/client";
import { eq } from "drizzle-orm";
import { mapActivity, mapMember, projectMember, scheduleItem } from "@/server/db/schema";
import { moveMapToProject } from "@/server/services/maps";
import {
  createScheduleItem,
  deleteScheduleItem,
  getCalendarEntries,
  listScheduleItems,
  listUpcoming,
  updateScheduleItem,
} from "@/server/services/schedule";
import { toKstDay } from "@/server/time";
import { createMapRow, createProjectFor, createUser } from "../helpers/fixtures";

let db: DB;
beforeAll(async () => {
  db = await createTestDb();
});

const mk = (name: string, o: { role?: "user" | "admin" } = {}) =>
  createUser(db, { username: `${name}_${Math.random().toString(36).slice(2, 7)}`, ...o });
const addPM = (projectId: string, userId: string, role: "owner" | "editor" | "viewer") =>
  db.insert(projectMember).values({ projectId, userId, role });
const plusDays = (n: number) => toKstDay(new Date(Date.now() + n * 86_400_000));

describe("schedule service", () => {
  it("end before start rejected", async () => {
    const u = await mk("u");
    const p = await createProjectFor(db, u.id, "p");
    await expect(
      createScheduleItem(db, u.id, { projectId: p.id, title: "x", startDate: "2026-05-10", endDate: "2026-05-09" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      createScheduleItem(db, u.id, { projectId: p.id, title: "x", startDate: "2026-02-30", endDate: "2026-03-01" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("viewer cannot create; editor can; update/delete follow the same rule", async () => {
    const owner = await mk("o");
    const viewer = await mk("v");
    const editor = await mk("e");
    const p = await createProjectFor(db, owner.id, "p");
    await addPM(p.id, viewer.id, "viewer");
    await addPM(p.id, editor.id, "editor");
    const input = { projectId: p.id, title: "일", startDate: "2026-05-01", endDate: "2026-05-02" };
    await expect(createScheduleItem(db, viewer.id, input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const item = await createScheduleItem(db, editor.id, input);
    expect(item.status).toBe("planned");
    await expect(updateScheduleItem(db, viewer.id, item.id, { title: "y" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(deleteScheduleItem(db, viewer.id, item.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const up = await updateScheduleItem(db, editor.id, item.id, { status: "done", endDate: "2026-05-03", assignee: "민수" });
    expect(up).toMatchObject({ status: "done", endDate: "2026-05-03", assignee: "민수" });
    await expect(updateScheduleItem(db, editor.id, item.id, { startDate: "2026-06-01" })).rejects.toMatchObject({ code: "VALIDATION" });
    await deleteScheduleItem(db, editor.id, item.id);
    await expect(deleteScheduleItem(db, editor.id, item.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("map-only invitee cannot see project schedule", async () => {
    const owner = await mk("o");
    const guest = await mk("g");
    const p = await createProjectFor(db, owner.id, "p");
    const m = await createMapRow(db, p.id, owner.id);
    await db.insert(mapMember).values({ mapId: m.id, userId: guest.id, role: "editor" });
    await createScheduleItem(db, owner.id, { projectId: p.id, title: "비공개", startDate: "2026-05-01", endDate: "2026-05-02" });
    expect(await listScheduleItems(db, guest.id, { from: "2026-05-01", to: "2026-05-31" })).toEqual([]);
    expect(await listScheduleItems(db, guest.id, { projectId: p.id, from: "2026-05-01", to: "2026-05-31" })).toEqual([]);
    await expect(
      createScheduleItem(db, guest.id, { projectId: p.id, title: "x", startDate: "2026-05-01", endDate: "2026-05-02" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("list returns items overlapping range across my projects", async () => {
    const u = await mk("u");
    const other = await mk("x");
    const admin = await mk("a", { role: "admin" });
    const p1 = await createProjectFor(db, u.id, "p1");
    const p2 = await createProjectFor(db, u.id, "p2");
    const p3 = await createProjectFor(db, other.id, "p3");
    const mkItem = (projectId: string, title: string, s: string, e: string, by = u.id) =>
      createScheduleItem(db, by, { projectId, title, startDate: s, endDate: e });
    await mkItem(p1.id, "inside", "2026-07-10", "2026-07-12");
    await mkItem(p2.id, "spans", "2026-06-25", "2026-07-02");
    await mkItem(p1.id, "before", "2026-06-01", "2026-06-30");
    await mkItem(p1.id, "after", "2026-08-01", "2026-08-02");
    await mkItem(p3.id, "theirs", "2026-07-05", "2026-07-06", other.id);
    const mine = await listScheduleItems(db, u.id, { from: "2026-07-01", to: "2026-07-31" });
    expect(mine.map((r) => r.title)).toEqual(["spans", "inside"]);
    expect(mine[0]).toMatchObject({ projectName: "p2" });
    const onlyP1 = await listScheduleItems(db, u.id, { projectId: p1.id, from: "2026-07-01", to: "2026-07-31" });
    expect(onlyP1.map((r) => r.title)).toEqual(["inside"]);
    const all = await listScheduleItems(db, admin.id, { from: "2026-07-01", to: "2026-07-31" });
    expect(all.map((r) => r.title)).toEqual(expect.arrayContaining(["spans", "inside", "theirs"]));
    const done = await listScheduleItems(db, u.id, { from: "2026-07-01", to: "2026-07-31", status: "done" });
    expect(done).toEqual([]);
  });

  it("calendar entries include map activity only when toggled", async () => {
    const u = await mk("u");
    const p = await createProjectFor(db, u.id, "p");
    const m = await createMapRow(db, p.id, u.id, "내 맵");
    await db.insert(mapActivity).values({ mapId: m.id, userId: u.id, kind: "created", day: "2026-09-10" });
    await createScheduleItem(db, u.id, { projectId: p.id, title: "일정", startDate: "2026-09-09", endDate: "2026-09-11" });
    const range = { from: "2026-09-01", to: "2026-09-30" };
    const off = await getCalendarEntries(db, u.id, { ...range, includeMapActivity: false });
    expect(off.map((e) => e.kind)).toEqual(["schedule"]);
    const on = await getCalendarEntries(db, u.id, { ...range, includeMapActivity: true });
    expect(on.map((e) => e.kind).sort()).toEqual(["mapCreated", "schedule"]);
    expect(on.find((e) => e.kind === "mapCreated")).toMatchObject({ day: "2026-09-10", mapId: m.id, title: "내 맵" });
  });

  it("upcoming excludes done and past items", async () => {
    const u = await mk("u");
    const p = await createProjectFor(db, u.id, "p");
    const mkItem = (title: string, s: number, e: number, status?: "done") =>
      createScheduleItem(db, u.id, { projectId: p.id, title, startDate: plusDays(s), endDate: plusDays(e), status });
    await mkItem("past", -5, -1);
    await mkItem("finished", 1, 2, "done");
    await mkItem("far", 30, 31);
    await mkItem("later", 5, 6);
    await mkItem("ongoing", -2, 3);
    await mkItem("soon", 1, 1);
    const up = await listUpcoming(db, u.id);
    expect(up.map((r) => r.title)).toEqual(["ongoing", "soon", "later"]);
  });

  it("mapId from another project rejected", async () => {
    const u = await mk("u");
    const p1 = await createProjectFor(db, u.id, "p1");
    const p2 = await createProjectFor(db, u.id, "p2");
    const m2 = await createMapRow(db, p2.id, u.id);
    const m1 = await createMapRow(db, p1.id, u.id);
    const base = { projectId: p1.id, title: "t", startDate: "2026-05-01", endDate: "2026-05-01" };
    await expect(createScheduleItem(db, u.id, { ...base, mapId: m2.id })).rejects.toMatchObject({ code: "VALIDATION" });
    const ok = await createScheduleItem(db, u.id, { ...base, mapId: m1.id });
    expect(ok.mapId).toBe(m1.id);
    await expect(updateScheduleItem(db, u.id, ok.id, { mapId: m2.id })).rejects.toMatchObject({ code: "VALIDATION" });
    expect((await updateScheduleItem(db, u.id, ok.id, { mapId: null })).mapId).toBeNull();
  });

  it("moving a map to another project unlinks it from the old project's schedule items", async () => {
    const u = await mk("u");
    const p1 = await createProjectFor(db, u.id, "p1");
    const p2 = await createProjectFor(db, u.id, "p2");
    const m = await createMapRow(db, p1.id, u.id, "옮길 맵");
    const item = await createScheduleItem(db, u.id, { projectId: p1.id, title: "t", startDate: "2026-06-01", endDate: "2026-06-01", mapId: m.id });
    expect(item.mapTitle).toBe("옮길 맵");
    await moveMapToProject(db, u.id, m.id, p2.id);
    const [row] = await listScheduleItems(db, u.id, { projectId: p1.id, from: "2026-06-01", to: "2026-06-01" });
    expect(row.mapId).toBeNull();
    expect(row.mapTitle).toBeNull();
  });

  it("never shows the title of a linked map that lives in another project", async () => {
    const u = await mk("u");
    const p1 = await createProjectFor(db, u.id, "p1");
    const p2 = await createProjectFor(db, u.id, "p2");
    const m1 = await createMapRow(db, p1.id, u.id, "같은 프로젝트");
    const other = await createMapRow(db, p2.id, u.id, "다른 프로젝트 맵");
    const item = await createScheduleItem(db, u.id, { projectId: p1.id, title: "t", startDate: "2026-06-02", endDate: "2026-06-02", mapId: m1.id });
    await db.update(scheduleItem).set({ mapId: other.id }).where(eq(scheduleItem.id, item.id)); // stale link
    const [row] = await listScheduleItems(db, u.id, { projectId: p1.id, from: "2026-06-02", to: "2026-06-02" });
    expect(row.mapTitle).toBeNull();
    expect(row.mapId).toBeNull(); // no link to the foreign map either
    expect((await updateScheduleItem(db, u.id, item.id, { title: "t2" })).mapTitle).toBeNull();
  });
});
