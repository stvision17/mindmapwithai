import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as Y from "yjs";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { map, meeting, projectMember } from "@/server/db/schema";
import { createMeeting, deleteMeeting } from "@/server/meetings/service";
import { ADOPT_TAKEN, ADOPT_TOO_BIG, adoptableMaps } from "@/server/meetings/adopt";
import { ensureMeetingMap } from "@/server/meetings/map";
import { createMap, softDeleteMap } from "@/server/services/maps";
import { fromOutline } from "@/lib/mindmap/outline";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser } from "../helpers/fixtures";

let db: DB;
let projectId: string, otherProjectId: string;
let owner: SessionUser, editor: SessionUser, viewer: SessionUser;

const mk = async (name: string): Promise<SessionUser> => {
  const u = await createUser(db, { username: `${name}_${Math.random().toString(36).slice(2, 7)}` });
  return { id: u.id, username: u.username!, nickname: u.name, role: "user", mustChangePassword: false, theme: "white" };
};
const upload = (mapId?: string, pid = projectId) => ({ projectId: pid, title: "회의", source: "upload" as const, attendees: [], mapId });
const newMap = async (title = "기존 맵", pid = projectId) => (await createMap(db, owner.id, { projectId: pid, title, templateKey: "blank" })).id;
const mapsIn = async (pid: string) => db.select({ id: map.id }).from(map).where(eq(map.projectId, pid));

beforeEach(async () => {
  db = await createTestDb();
  owner = await mk("owner");
  editor = await mk("editor");
  viewer = await mk("viewer");
  projectId = (await createProjectFor(db, owner.id, "P")).id;
  otherProjectId = (await createProjectFor(db, owner.id, "Q")).id;
  await db.insert(projectMember).values([
    { projectId, userId: editor.id, role: "editor" },
    { projectId, userId: viewer.id, role: "viewer" },
  ]);
});

describe("a meeting on an existing map (음성회의로 전환)", () => {
  it("links the chosen map at creation; ensureMeetingMap makes no new map", async () => {
    const mapId = await newMap();
    const before = (await mapsIn(projectId)).length;
    const m = await createMeeting(db, editor, upload(mapId));
    expect(m.mapId).toBe(mapId);
    expect(m.mapAdopted).toBe(true);
    expect(m.mapLinkedAt).not.toBeNull();
    expect(await ensureMeetingMap(db, m.id)).toBe(mapId);
    expect((await mapsIn(projectId)).length).toBe(before);
  });

  it("a map takes one meeting: a second one is refused, two at once give exactly one", async () => {
    const mapId = await newMap();
    await createMeeting(db, editor, upload(mapId));
    await expect(createMeeting(db, owner, upload(mapId))).rejects.toMatchObject({ message: ADOPT_TAKEN });
    const other = await newMap("다른 맵");
    const both = await Promise.allSettled([createMeeting(db, owner, upload(other)), createMeeting(db, editor, upload(other))]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = both.find((r): r is PromiseRejectedResult => r.status === "rejected")!;
    expect(refused.reason).toMatchObject({ code: "CONFLICT", message: ADOPT_TAKEN });
  });

  it("refuses a map of another project, a trashed map, and a viewer", async () => {
    await expect(createMeeting(db, owner, upload(await newMap("남의", otherProjectId)))).rejects.toMatchObject({ code: "FORBIDDEN" });
    const trashed = await newMap("버린 맵");
    await softDeleteMap(db, owner.id, trashed);
    await expect(createMeeting(db, owner, upload(trashed))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(createMeeting(db, viewer, upload(await newMap()))).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refuses a map too large for the meeting AI", async () => {
    const mapId = await newMap("큰 맵");
    const doc = new Y.Doc();
    fromOutline(doc, ["- 큰 맵", ...Array.from({ length: 900 }, (_, i) => `  - 아주 긴 항목 ${i} ${"가".repeat(30)}`)].join("\n"));
    await db.update(map).set({ ydoc: Buffer.from(Y.encodeStateAsUpdate(doc)) }).where(eq(map.id, mapId));
    await expect(createMeeting(db, owner, upload(mapId))).rejects.toMatchObject({ message: ADOPT_TOO_BIG });
    expect((await adoptableMaps(db, owner, projectId)).find((x) => x.id === mapId)?.reason).toBe(ADOPT_TOO_BIG);
  });

  it("adoptableMaps marks a taken map and hides maps the user can't edit", async () => {
    const taken = await newMap("회의 맵");
    const free = await newMap("빈 맵");
    await createMeeting(db, owner, upload(taken));
    const list = await adoptableMaps(db, owner, projectId);
    expect(list.find((x) => x.id === taken)?.reason).toBe(ADOPT_TAKEN);
    expect(list.find((x) => x.id === free)?.reason).toBeNull();
    expect(await adoptableMaps(db, viewer, projectId)).toEqual([]);
  });

  it("deleting an adopted meeting keeps the map, which can then take a new meeting", async () => {
    const mapId = await newMap();
    const m = await createMeeting(db, owner, upload(mapId));
    await deleteMeeting(db, owner, m.id);
    const [row] = await db.select().from(meeting).where(eq(meeting.id, m.id));
    expect(row.deletedAt).not.toBeNull();
    const [mp] = await db.select().from(map).where(eq(map.id, mapId));
    expect(mp.deletedAt).toBeNull();
    await expect(createMeeting(db, owner, upload(mapId))).resolves.toMatchObject({ mapId });
  });

  it("deleting a normal meeting still trashes the map it made", async () => {
    const m = await createMeeting(db, owner, upload());
    const mapId = (await ensureMeetingMap(db, m.id))!;
    await deleteMeeting(db, owner, m.id);
    const [mp] = await db.select().from(map).where(eq(map.id, mapId));
    expect(mp.deletedAt).not.toBeNull();
  });
});
