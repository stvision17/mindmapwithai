import { beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import * as Y from "yjs";
import { createTestDb } from "../helpers/testDb";
import type { DB } from "@/server/db/client";
import { map, mapMember, meeting, projectMember } from "@/server/db/schema";
import {
  createFolder,
  createMap,
  listMapActivity,
  clearPeopleCache,
  listMapPeople,
  listMaps,
  listTrash,
  moveMapToFolder,
  moveMapToProject,
  purgeMap,
  recordMapView,
  recordMapEdited,
  renameMap,
  restoreMap,
  setFavorite,
  setMapTags,
  softDeleteMap,
} from "@/server/services/maps";
import { ensurePersonalProject, listProjectsForUser } from "@/server/services/projects";
import { onAccessChanged } from "@/server/events";
import { toOutline } from "@/lib/mindmap/outline";
import { TEMPLATES } from "@/lib/mindmap/templates";
import { createProjectFor, createUser } from "../helpers/fixtures";
import { meetingFixture, newMeeting } from "../helpers/meetings";
import { deleteMeeting, getMeetingAccess, trashableMapId } from "@/server/meetings/service";
import { withMeetings } from "@/server/meetings/listing";

const removed = vi.hoisted(() => [] as string[]);
vi.mock("@/server/meetings/files", async (orig) => ({
  ...(await orig<typeof import("@/server/meetings/files")>()),
  removeMeetingFiles: async (id: string) => void removed.push(id),
}));
const flag = vi.hoisted(() => ({ on: true }));
vi.mock("@/server/meetings/flag", () => ({ meetingsEnabled: () => flag.on }));

let db: DB;
beforeAll(async () => {
  db = await createTestDb();
});

const mk = (name: string, o: { role?: "user" | "admin" } = {}) =>
  createUser(db, { username: `${name}_${Math.random().toString(36).slice(2, 7)}`, ...o });
const addPM = (projectId: string, userId: string, role: "owner" | "editor" | "viewer") =>
  db.insert(projectMember).values({ projectId, userId, role });
const addMM = (mapId: string, userId: string, role: "editor" | "viewer") =>
  db.insert(mapMember).values({ mapId, userId, role });
const nm = (p: string) => `${p}-${Math.random().toString(36).slice(2, 7)}`;

describe("maps service", () => {
  it("createMap without project goes to personal project", async () => {
    const u = await mk("u");
    const m = await createMap(db, u.id, { title: "첫 맵", templateKey: "blank" });
    const personal = await ensurePersonalProject(db, u.id);
    expect(m.projectId).toBe(personal.id);
  });

  it("createMap from template has template outline", async () => {
    const u = await mk("u");
    const m = await createMap(db, u.id, { title: "아이디어", templateKey: "brainstorm" });
    const [row] = await db.select().from(map).where(eq(map.id, m.id));
    const doc = new Y.Doc();
    Y.applyUpdate(doc, row.ydoc!);
    expect(toOutline(doc)).toBe(TEMPLATES.brainstorm.outline);
  });

  it("createMap blank uses the title as root text", async () => {
    const u = await mk("u");
    const m = await createMap(db, u.id, { title: "내 주제", templateKey: "blank" });
    const [row] = await db.select().from(map).where(eq(map.id, m.id));
    const doc = new Y.Doc();
    Y.applyUpdate(doc, row.ydoc!);
    expect(toOutline(doc)).toBe("- 내 주제");
  });

  it("new maps start as 오른쪽 트리 (root layout right), blank and templates alike", async () => {
    const u = await mk("u");
    for (const templateKey of ["blank", "brainstorm", "kids"] as const) {
      const m = await createMap(db, u.id, { title: "새 맵", templateKey });
      const [row] = await db.select().from(map).where(eq(map.id, m.id));
      const doc = new Y.Doc();
      Y.applyUpdate(doc, row.ydoc!);
      const rootId = doc.getMap("meta").get("rootId") as string;
      expect((doc.getMap("nodes").get(rootId) as Y.Map<unknown>).get("layout"), templateKey).toBe("right");
    }
  });

  it("map-only editor cannot create map in that project", async () => {
    const owner = await mk("o");
    const p = await createProjectFor(db, owner.id, "P");
    const m = await createMap(db, owner.id, { projectId: p.id, title: "m", templateKey: "blank" });
    const ed = await mk("e");
    await addMM(m.id, ed.id, "editor");
    await expect(createMap(db, ed.id, { projectId: p.id, title: "x", templateKey: "blank" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("listMaps shows shared map with sharedWithMe=true", async () => {
    const owner = await mk("o");
    const guest = await mk("g");
    const p = await createProjectFor(db, owner.id, "P");
    const m = await createMap(db, owner.id, { projectId: p.id, title: "공유", templateKey: "blank" });
    await addMM(m.id, guest.id, "viewer");
    const g = await listMaps(db, guest.id, { sort: "updated" });
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ id: m.id, sharedWithMe: true, access: "viewer", projectName: "P", isFavorite: false });
    const o = await listMaps(db, owner.id, { sort: "updated" });
    expect(o.find((x) => x.id === m.id)).toMatchObject({ sharedWithMe: false, access: "owner" });
  });

  it("search by title and tag", async () => {
    const u = await mk("u");
    const a = await createMap(db, u.id, { title: "Alpha Plan", templateKey: "blank" });
    const b = await createMap(db, u.id, { title: "Other", templateKey: "blank" });
    await setMapTags(db, u.id, b.id, ["Roadmap", "100%"]);
    const ids = async (query: string) => (await listMaps(db, u.id, { sort: "updated", query })).map((x) => x.id);
    expect(await ids("alpha")).toEqual([a.id]);
    expect(await ids("roadmap")).toEqual([b.id]);
    expect(await ids("100%")).toEqual([b.id]);
    expect(await ids("%")).toEqual([b.id]);
    expect(await ids("_")).toEqual([]);
    const byTag = await listMaps(db, u.id, { sort: "updated", tag: "roadmap" });
    expect(byTag.map((x) => x.id)).toEqual([b.id]);
  });

  it("favorites filter", async () => {
    const u = await mk("u");
    const a = await createMap(db, u.id, { title: "a", templateKey: "blank" });
    await createMap(db, u.id, { title: "b", templateKey: "blank" });
    await setFavorite(db, u.id, a.id, true);
    const fav = await listMaps(db, u.id, { sort: "created", favoritesOnly: true });
    expect(fav.map((x) => x.id)).toEqual([a.id]);
    expect(fav[0].isFavorite).toBe(true);
    await setFavorite(db, u.id, a.id, false);
    expect(await listMaps(db, u.id, { sort: "created", favoritesOnly: true })).toHaveLength(0);
  });

  it("edit at KST morning is recorded on KST day", async () => {
    const u = await mk("u");
    const m = await createMap(db, u.id, { title: "t", templateKey: "blank" });
    await db.update(map).set({ updatedAt: new Date("2026-01-01T00:00:00Z") }).where(eq(map.id, m.id));
    await recordMapEdited(db, m.id, u.id, new Date("2026-11-26T23:30:00Z"));
    const acts = await listMapActivity(db, u.id, { from: "2026-11-27", to: "2026-11-27" });
    expect(acts).toContainEqual({ day: "2026-11-27", mapId: m.id, title: "t", kind: "edited" });
    const [row] = await db.select().from(map).where(eq(map.id, m.id));
    expect(row.updatedAt.toISOString()).toBe("2026-11-26T23:30:00.000Z");
  });

  it("recordMapEdited never moves updatedAt backwards", async () => {
    const u = await mk("u");
    const m = await createMap(db, u.id, { title: "t", templateKey: "blank" });
    await db.update(map).set({ updatedAt: new Date("2026-06-01T12:00:00Z") }).where(eq(map.id, m.id));
    await recordMapEdited(db, m.id, u.id, new Date("2026-05-01T12:00:00Z"));
    const [row] = await db.select().from(map).where(eq(map.id, m.id));
    expect(row.updatedAt.toISOString()).toBe("2026-06-01T12:00:00.000Z");
    const acts = await listMapActivity(db, u.id, { from: "2026-05-01", to: "2026-05-01" });
    expect(acts).toContainEqual({ day: "2026-05-01", mapId: m.id, title: "t", kind: "edited" });
  });

  it("multiple edits same day produce one edited activity", async () => {
    const u = await mk("u");
    const m = await createMap(db, u.id, { title: "t", templateKey: "blank" });
    await recordMapEdited(db, m.id, u.id, new Date("2026-03-01T01:00:00Z"));
    await recordMapEdited(db, m.id, u.id, new Date("2026-03-01T05:00:00Z"));
    const acts = await listMapActivity(db, u.id, { from: "2026-03-01", to: "2026-03-01" });
    expect(acts.filter((a) => a.mapId === m.id && a.kind === "edited")).toHaveLength(1);
  });

  it("listMapActivity rejects impossible dates, reversed and over-long ranges", async () => {
    const u = await mk("u");
    const bad = [
      { from: "2026-13-45", to: "2026-13-46" },
      { from: "2026-02-30", to: "2026-03-01" },
      { from: "2026-11-10", to: "2026-11-01" },
      { from: "2026-01-01", to: "2026-12-31" },
    ];
    for (const r of bad) await expect(listMapActivity(db, u.id, r)).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(listMapActivity(db, u.id, { from: "2026-11-01", to: "2026-12-05" })).resolves.toEqual([]);
  });

  it("listMapActivity hides maps the user cannot access", async () => {
    const a = await mk("a");
    const b = await mk("b");
    const m = await createMap(db, a.id, { title: "secret", templateKey: "blank" });
    await recordMapEdited(db, m.id, a.id, new Date("2026-04-01T01:00:00Z"));
    const acts = await listMapActivity(db, b.id, { from: "2026-04-01", to: "2026-04-30" });
    expect(acts.find((x) => x.mapId === m.id)).toBeUndefined();
  });

  it("viewer cannot delete map", async () => {
    const owner = await mk("o");
    const v = await mk("v");
    const p = await createProjectFor(db, owner.id, "P");
    await addPM(p.id, v.id, "viewer");
    const m = await createMap(db, owner.id, { projectId: p.id, title: "m", templateKey: "blank" });
    await expect(softDeleteMap(db, v.id, m.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("soft-deleted map leaves list and appears in trash; restore brings it back", async () => {
    const u = await mk("u");
    const m = await createMap(db, u.id, { title: "gone", templateKey: "blank" });
    await softDeleteMap(db, u.id, m.id);
    expect((await listMaps(db, u.id, { sort: "updated" })).find((x) => x.id === m.id)).toBeUndefined();
    expect((await listTrash(db, u.id)).map((x) => x.id)).toContain(m.id);
    await restoreMap(db, u.id, m.id);
    expect((await listMaps(db, u.id, { sort: "updated" })).find((x) => x.id === m.id)).toBeDefined();
    expect((await listTrash(db, u.id)).map((x) => x.id)).not.toContain(m.id);
  });

  it("purgeMap is project-owner only and requires trash", async () => {
    const owner = await mk("o");
    const ed = await mk("e");
    const p = await createProjectFor(db, owner.id, "P");
    await addPM(p.id, ed.id, "editor");
    const m = await createMap(db, owner.id, { projectId: p.id, title: "m", templateKey: "blank" });
    await expect(purgeMap(db, owner.id, m.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await softDeleteMap(db, ed.id, m.id);
    await expect(purgeMap(db, ed.id, m.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await purgeMap(db, owner.id, m.id);
    expect(await db.select().from(map).where(eq(map.id, m.id))).toHaveLength(0);
  });

  it("map-only editor cannot delete map", async () => {
    const owner = await mk("o");
    const ed = await mk("e");
    const p = await createProjectFor(db, owner.id, "P");
    const m = await createMap(db, owner.id, { projectId: p.id, title: "m", templateKey: "blank" });
    await addMM(m.id, ed.id, "editor");
    await expect(softDeleteMap(db, ed.id, m.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(renameMap(db, ed.id, m.id, "renamed")).resolves.toBeUndefined();
  });

  it("map-only editor cannot move map to their own project", async () => {
    const owner = await mk("o");
    const ed = await mk("e");
    const p = await createProjectFor(db, owner.id, "P");
    const mine = await createProjectFor(db, ed.id, "Mine");
    const m = await createMap(db, owner.id, { projectId: p.id, title: "m", templateKey: "blank" });
    await addMM(m.id, ed.id, "editor");
    await expect(moveMapToProject(db, ed.id, m.id, mine.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("a project editor cannot move a project's map out to their own project; the project owner can", async () => {
    const owner = await mk("po");
    const ed = await mk("pe");
    const p = await createProjectFor(db, owner.id, "Company");
    await addPM(p.id, ed.id, "editor");
    const mine = await createProjectFor(db, ed.id, "Mine");
    const m = await createMap(db, owner.id, { projectId: p.id, title: "m", templateKey: "blank" });
    await expect(moveMapToProject(db, ed.id, m.id, mine.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const other = await createProjectFor(db, owner.id, "Other");
    await expect(moveMapToProject(db, owner.id, m.id, other.id)).resolves.toBeUndefined();
  });

  it("moveMapToProject removes map invites and emits accessChanged for each removed user", async () => {
    const owner = await mk("o");
    const g1 = await mk("g1");
    const g2 = await mk("g2");
    const src = await createProjectFor(db, owner.id, "Src");
    const dst = await createProjectFor(db, owner.id, "Dst");
    const m = await createMap(db, owner.id, { projectId: src.id, title: "m", templateKey: "blank" });
    await addMM(m.id, g1.id, "viewer");
    await addMM(m.id, g2.id, "editor");
    const seen: string[] = [];
    const off = onAccessChanged((c) => {
      if (c.mapId === m.id) seen.push(c.userId);
    });
    await moveMapToProject(db, owner.id, m.id, dst.id);
    off();
    expect(seen).toEqual(expect.arrayContaining([g1.id, g2.id]));
    expect(await db.select().from(mapMember).where(eq(mapMember.mapId, m.id))).toHaveLength(0);
    const [row] = await db.select().from(map).where(eq(map.id, m.id));
    expect(row.projectId).toBe(dst.id);
  });

  it("folders: create and move within the same project only", async () => {
    const owner = await mk("o");
    const p = await createProjectFor(db, owner.id, "P");
    const other = await createProjectFor(db, owner.id, "Q");
    const f = await createFolder(db, owner.id, p.id, "폴더");
    const fo = await createFolder(db, owner.id, other.id, "다른");
    const m = await createMap(db, owner.id, { projectId: p.id, folderId: f.id, title: "m", templateKey: "blank" });
    expect((await listMaps(db, owner.id, { sort: "updated", folderId: f.id })).map((x) => x.id)).toEqual([m.id]);
    await expect(moveMapToFolder(db, owner.id, m.id, fo.id)).rejects.toMatchObject({ code: "VALIDATION" });
    await moveMapToFolder(db, owner.id, m.id, null);
    expect(await listMaps(db, owner.id, { sort: "updated", folderId: f.id })).toHaveLength(0);
  });

  it("admin sees all non-deleted maps", async () => {
    const admin = await mk("adm", { role: "admin" });
    const u = await mk("u");
    const m = await createMap(db, u.id, { title: nm("adm-visible"), templateKey: "blank" });
    expect((await listMaps(db, admin.id, { sort: "updated" })).find((x) => x.id === m.id)).toMatchObject({
      access: "admin",
      sharedWithMe: false,
    });
  });
});

describe("listMapPeople", () => {
  const stampedDoc = (userId: string) => {
    const d = new Y.Doc();
    const nodes = d.getMap("nodes") as Y.Map<Y.Map<unknown>>;
    const n = new Y.Map<unknown>();
    n.set("editedBy", userId);
    nodes.set("n1", n);
    return Y.encodeStateAsUpdate(d);
  };

  it("lists project members, map members and stampers; 403 for a non-member", async () => {
    const owner = await mk("o");
    const p = await createProjectFor(db, owner.id, "P");
    const m = await createMap(db, owner.id, { projectId: p.id, title: "m", templateKey: "blank" });
    const guest = await mk("g");
    await addMM(m.id, guest.id, "viewer");
    const bot = await mk("claude");
    await db.update(map).set({ ydoc: Buffer.from(stampedDoc(bot.id)) }).where(eq(map.id, m.id));
    const out = await listMapPeople(db, null, guest.id, m.id);
    const ids = out.map((x) => x.id);
    expect(ids).toEqual(expect.arrayContaining([owner.id, guest.id, bot.id]));
    expect(out.every((x) => typeof x.nickname === "string" && x.nickname.length > 0)).toBe(true);
    const stranger = await mk("s");
    await expect(listMapPeople(db, null, stranger.id, m.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("prefers the live document over the stored one", async () => {
    const owner = await mk("o");
    const m = await createMap(db, owner.id, { title: "m", templateKey: "blank" });
    const bot = await mk("bot");
    const out = await listMapPeople(db, { getLiveState: () => stampedDoc(bot.id) }, owner.id, m.id);
    expect(out.map((x) => x.id)).toContain(bot.id);
  });

  it("caches per map for a while", async () => {
    clearPeopleCache();
    const owner = await mk("o");
    const m = await createMap(db, owner.id, { title: "m", templateKey: "blank" });
    const bot = await mk("bot");
    let live: Uint8Array | null = null;
    const collab = { getLiveState: () => live };
    expect((await listMapPeople(db, collab, owner.id, m.id)).map((x) => x.id)).not.toContain(bot.id);
    live = stampedDoc(bot.id);
    expect((await listMapPeople(db, collab, owner.id, m.id)).map((x) => x.id)).not.toContain(bot.id);
    clearPeopleCache();
    expect((await listMapPeople(db, collab, owner.id, m.id)).map((x) => x.id)).toContain(bot.id);
  });
});

describe("recent order: edited or opened by me", () => {
  it("a map I just opened jumps ahead of a newer edit; its project follows", async () => {
    const u = await mk("viewer");
    const a = await createMap(db, u.id, { title: "오래된", templateKey: "blank" });
    const p2 = await createProjectFor(db, u.id, "두번째");
    const b = await createMap(db, u.id, { projectId: p2.id, title: "새것", templateKey: "blank" });
    await db.update(map).set({ updatedAt: new Date(Date.now() - 86_400_000) }).where(eq(map.id, a.id));
    expect((await listMaps(db, u.id, { sort: "updated" })).map((m) => m.id)).toEqual([b.id, a.id]);
    await new Promise((r) => setTimeout(r, 5));
    await recordMapView(db, u.id, a.id);
    expect((await listMaps(db, u.id, { sort: "updated" })).map((m) => m.id)).toEqual([a.id, b.id]);
    // another user's view never reorders mine
    const other = await mk("other");
    await recordMapView(db, other.id, b.id);
    expect((await listMaps(db, u.id, { sort: "updated" }))[0].id).toBe(a.id);
    const ps = await listProjectsForUser(db, u.id);
    expect(ps[0].isPersonal).toBe(true);
    expect(ps.map((p) => p.id)).toContain(p2.id);
  });

  it("projects: opening a map in the older team moves it ahead of a newer one", async () => {
    const u = await mk("porder");
    const old = await createProjectFor(db, u.id, "옛팀");
    const m = await createMap(db, u.id, { projectId: old.id, title: "옛맵", templateKey: "blank" });
    await db.update(map).set({ updatedAt: new Date(Date.now() - 86_400_000) }).where(eq(map.id, m.id));
    await new Promise((r) => setTimeout(r, 5));
    const fresh = await createProjectFor(db, u.id, "새팀");
    const teams = async () => (await listProjectsForUser(db, u.id)).filter((p) => !p.isPersonal).map((p) => p.id);
    expect((await teams())[0]).toBe(fresh.id);
    await new Promise((r) => setTimeout(r, 5));
    await recordMapView(db, u.id, m.id);
    expect((await teams())[0]).toBe(old.id);
  });
});

describe("a meeting's map in the trash (D4)", () => {
  const meetingRow = async (id: string) => (await db.select().from(meeting).where(eq(meeting.id, id)))[0];
  const mapRow = async (id: string) => (await db.select({ deletedAt: map.deletedAt }).from(map).where(eq(map.id, id)))[0];
  /** A done meeting with a map in its own project. */
  async function meetingWithMap(status: "done" | "recording" = "done") {
    const f = await meetingFixture(db);
    const id = await newMeeting(db, f.owner, f.projectId, { status });
    const m = await createMap(db, f.owner.id, { projectId: f.projectId, title: "회의 맵", templateKey: "blank" });
    await db.update(meeting).set({ mapId: m.id }).where(eq(meeting.id, id));
    return { ...f, id, mapId: m.id };
  }

  it("deleting a meeting map hides its meeting with the same deletedAt", async () => {
    const { editor, id, mapId } = await meetingWithMap();
    await softDeleteMap(db, editor.id, mapId);
    const at = (await mapRow(mapId)).deletedAt;
    expect(at).toBeInstanceOf(Date);
    expect((await meetingRow(id)).deletedAt).toEqual(at);
    expect((await listTrash(db, editor.id)).find((x) => x.id === mapId)?.hasMeeting).toBe(true);
    // no meeting-only row left behind
    const got = await withMeetings(db, editor.id, await listMaps(db, editor.id, { sort: "updated" }));
    expect(got.meetingOnly.map((r) => r.id)).not.toContain(id);
  });

  it("restoring brings back only the meeting hidden with it", async () => {
    const { owner, editor, projectId, id, mapId } = await meetingWithMap();
    const earlier = await newMeeting(db, owner, projectId, { status: "done" });
    await deleteMeeting(db, owner, earlier); // no map yet: deleted on its own
    await db.update(meeting).set({ mapId, deletedAt: new Date(Date.now() - 60_000) }).where(eq(meeting.id, earlier));
    await softDeleteMap(db, editor.id, mapId);
    expect((await meetingRow(id)).deletedAt).not.toBeNull();
    await restoreMap(db, editor.id, mapId);
    expect((await mapRow(mapId)).deletedAt).toBeNull();
    expect((await meetingRow(id)).deletedAt).toBeNull();
    expect((await meetingRow(earlier)).deletedAt).not.toBeNull();
  });

  it("a job cut off while hidden is queued again on restore", async () => {
    const { editor, id, mapId } = await meetingWithMap();
    await db.update(meeting).set({ status: "transcribing", progress: 40 }).where(eq(meeting.id, id));
    await softDeleteMap(db, editor.id, mapId);
    await restoreMap(db, editor.id, mapId);
    expect(await meetingRow(id)).toMatchObject({ status: "queued", progress: 0, deletedAt: null });
  });

  it("a recording meeting's map cannot be deleted", async () => {
    const { editor, id, mapId } = await meetingWithMap("recording");
    await expect(softDeleteMap(db, editor.id, mapId)).rejects.toMatchObject({
      code: "CONFLICT", message: "녹음 중인 회의의 맵은 지울 수 없어요",
    });
    expect((await mapRow(mapId)).deletedAt).toBeNull();
    expect((await meetingRow(id)).deletedAt).toBeNull();
  });

  it("with meetings off a stuck recording still blocks the delete, with a neutral message", async () => {
    const { editor, mapId } = await meetingWithMap("recording");
    flag.on = false;
    try {
      await expect(softDeleteMap(db, editor.id, mapId)).rejects.toMatchObject({
        code: "CONFLICT", message: "진행 중인 작업이 있어 지금은 지울 수 없어요",
      });
    } finally {
      flag.on = true;
    }
  });

  it("without meeting manage rights only the map goes", async () => {
    const { owner, viewer, id, mapId } = await meetingWithMap();
    // the map moved to a project where the meeting's viewer is an editor
    const other = await createProjectFor(db, owner.id, "Q");
    await addPM(other.id, viewer.id, "editor");
    await db.update(map).set({ projectId: other.id }).where(eq(map.id, mapId));
    await softDeleteMap(db, viewer.id, mapId);
    expect((await mapRow(mapId)).deletedAt).not.toBeNull();
    expect((await meetingRow(id)).deletedAt).toBeNull();
    expect((await listTrash(db, viewer.id)).find((x) => x.id === mapId)?.hasMeeting).toBe(false);
    const got = await withMeetings(db, viewer.id, await listMaps(db, viewer.id, { sort: "updated" }));
    expect(got.meetingOnly.map((r) => r.id)).toContain(id);
  });

  it("purging removes the hidden meeting's files", async () => {
    const { owner, id, mapId } = await meetingWithMap();
    await softDeleteMap(db, owner.id, mapId);
    removed.length = 0;
    await purgeMap(db, owner.id, mapId);
    expect(removed).toEqual([id]);
    expect(await meetingRow(id)).toMatchObject({ mapId: null });
    expect((await meetingRow(id)).deletedAt).not.toBeNull();
  });

  it("deleting from the meeting screen sends the map to trash", async () => {
    const { editor, id, mapId } = await meetingWithMap();
    expect(await trashableMapId(db, editor, id)).toBe(mapId); // the page says: to the trash
    removed.length = 0;
    await deleteMeeting(db, editor, id);
    const at = (await mapRow(mapId)).deletedAt;
    expect(at).not.toBeNull();
    expect((await meetingRow(id)).deletedAt).toEqual(at);
    expect(removed).toEqual([]); // reversible: files kept
    await restoreMap(db, editor.id, mapId);
    expect((await meetingRow(id)).deletedAt).toBeNull();
  });

  it("deleting from the meeting screen without map delete rights hides only the meeting", async () => {
    const { owner, editor, id, mapId } = await meetingWithMap();
    const other = await createProjectFor(db, owner.id, "Q"); // editor is not a member here
    await db.update(map).set({ projectId: other.id }).where(eq(map.id, mapId));
    expect(await trashableMapId(db, editor, id)).toBeNull(); // the page warns: gone for good
    await deleteMeeting(db, editor, id);
    expect((await mapRow(mapId)).deletedAt).toBeNull();
    expect((await meetingRow(id)).deletedAt).not.toBeNull();
  });

  it("a meeting that started recording after the check is not hidden", async () => {
    const { editor, id, mapId } = await meetingWithMap();
    await db.update(map).set({ deletedAt: new Date() }).where(eq(map.id, mapId)); // no restorable path
    await db.update(meeting).set({ status: "recording" }).where(eq(meeting.id, id));
    removed.length = 0;
    await expect(deleteMeeting(db, editor, id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await meetingRow(id)).deletedAt).toBeNull();
    expect(removed).toEqual([]);
  });

  it("deleting a trashed map again keeps the stamps, and restore still brings the meeting back", async () => {
    const { owner, editor, id, mapId } = await meetingWithMap();
    const admin = await mk("adm", { role: "admin" });
    // a double-submitted delete: one wins, the other is a no-op or NOT_FOUND
    await Promise.all([softDeleteMap(db, editor.id, mapId), softDeleteMap(db, editor.id, mapId).catch(() => null)]);
    const at = (await mapRow(mapId)).deletedAt;
    expect((await meetingRow(id)).deletedAt).toEqual(at);
    await new Promise((r) => setTimeout(r, 5));
    await softDeleteMap(db, admin.id, mapId); // an admin still reaches a trashed map: no restamp
    expect((await mapRow(mapId)).deletedAt).toEqual(at);
    expect((await listTrash(db, editor.id)).find((x) => x.id === mapId)?.hasMeeting).toBe(true);
    // another map editor restores it
    await restoreMap(db, owner.id, mapId);
    expect((await meetingRow(id)).deletedAt).toBeNull();
  });

  it("a second restore of the same delete finds nothing", async () => {
    const { editor, id, mapId } = await meetingWithMap();
    await softDeleteMap(db, editor.id, mapId);
    const r = await Promise.allSettled([restoreMap(db, editor.id, mapId), restoreMap(db, editor.id, mapId)]);
    expect(r.filter((x) => x.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    for (const x of r) if (x.status === "rejected") expect(x.reason).toMatchObject({ code: "NOT_FOUND" });
    expect((await mapRow(mapId)).deletedAt).toBeNull();
    expect((await meetingRow(id)).deletedAt).toBeNull();
  });

  it("a map editor without meeting rights restores the meeting too, but still cannot read it", async () => {
    const { owner, id, mapId } = await meetingWithMap();
    const other = await createProjectFor(db, owner.id, "Q");
    const outsider = await mk("out");
    await addPM(other.id, outsider.id, "editor");
    await db.update(map).set({ projectId: other.id }).where(eq(map.id, mapId));
    await softDeleteMap(db, owner.id, mapId); // owner manages the meeting's project: carried
    expect((await meetingRow(id)).deletedAt).not.toBeNull();
    expect((await listTrash(db, outsider.id)).find((x) => x.id === mapId)?.hasMeeting).toBe(false);
    await restoreMap(db, outsider.id, mapId);
    expect((await meetingRow(id)).deletedAt).toBeNull();
    const asOutsider = { id: outsider.id, username: outsider.username!, nickname: outsider.name, role: "user" as const, mustChangePassword: false, theme: "white" as const };
    await expect(getMeetingAccess(db, asOutsider, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("purging leaves a meeting deleted on its own to its own lifecycle", async () => {
    const { owner, projectId, id, mapId } = await meetingWithMap();
    const alone = await newMeeting(db, owner, projectId, { status: "done" });
    await db.update(meeting).set({ mapId, deletedAt: new Date(Date.now() - 60_000) }).where(eq(meeting.id, alone));
    await softDeleteMap(db, owner.id, mapId);
    removed.length = 0;
    await purgeMap(db, owner.id, mapId);
    expect(removed).toEqual([id]);
  });

  it("a meeting of a project the purger cannot manage blocks the purge", async () => {
    const { editor, id, mapId } = await meetingWithMap();
    const q = await mk("q");
    const other = await createProjectFor(db, q.id, "Q");
    await addPM(other.id, editor.id, "editor");
    await db.update(map).set({ projectId: other.id }).where(eq(map.id, mapId));
    await softDeleteMap(db, editor.id, mapId); // editor manages both: carried
    removed.length = 0;
    await expect(purgeMap(db, q.id, mapId)).rejects.toMatchObject({
      code: "CONFLICT", message: "다른 프로젝트 회의가 함께 있어 영구 삭제할 수 없어요",
    });
    expect(await mapRow(mapId)).toBeDefined();
    expect(removed).toEqual([]);
    expect((await meetingRow(id)).deletedAt).not.toBeNull();
  });
});
