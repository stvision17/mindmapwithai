import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import type { NodeData } from "@/lib/mindmap/doc";
import { projectMember, storedFile } from "@/server/db/schema";
import { createMap, moveMapToProject, purgeMap, softDeleteMap } from "@/server/services/maps";
import { openFile, projectUsage, QUOTA_FULL_MESSAGE, STORAGE_QUOTA_KEY } from "@/server/storage/files";
import { setSetting } from "@/server/services/settings";
import { localOpen } from "@/server/storage/local";
import { ORPHAN_KEEP_MS, saveAttachment, sweepOrphanAttachments } from "@/server/storage/attachments";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser } from "../helpers/fixtures";

let db: DB;
let dir: string;
let projectId: string, otherProjectId: string;
let owner: SessionUser, viewer: SessionUser, outsider: SessionUser;
const saved = process.env.FILE_DIR;

const mk = async (name: string): Promise<SessionUser> => {
  const u = await createUser(db, { username: `${name}_${Math.random().toString(36).slice(2, 7)}` });
  return { id: u.id, username: u.username!, nickname: u.name, role: "user", mustChangePassword: false, theme: "white" };
};
const bytes = (s: string) => new TextEncoder().encode(s);
const node = (fileId: string | null) => ({ file: fileId ? { id: fileId, name: "a", size: 1 } : null }) as NodeData;
const DAY = 86_400_000;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "attach-"));
  process.env.FILE_DIR = dir;
});
afterAll(async () => {
  if (saved === undefined) delete process.env.FILE_DIR;
  else process.env.FILE_DIR = saved;
  await fs.rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  db = await createTestDb();
  owner = await mk("owner");
  viewer = await mk("viewer");
  outsider = await mk("outsider");
  projectId = (await createProjectFor(db, owner.id, "P")).id;
  otherProjectId = (await createProjectFor(db, outsider.id, "Q")).id;
  await db.insert(projectMember).values({ projectId, userId: viewer.id, role: "viewer" });
});

const newMap = async () => (await createMap(db, owner.id, { projectId, title: "맵", templateKey: "blank" })).id;

describe("node attachments", () => {
  it("an editor attaches; a viewer downloads; a viewer can't attach; an outsider can't download", async () => {
    const mapId = await newMap();
    const f = await saveAttachment(db, owner.id, mapId, "견적서.xlsx", bytes("hello"));
    expect(f).toMatchObject({ name: "견적서.xlsx", size: 5 });
    expect((await openFile(db, viewer, f.id)).size).toBe(5);
    await expect(saveAttachment(db, viewer.id, mapId, "x.bin", bytes("x"))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(openFile(db, outsider, f.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(otherProjectId).toBeTruthy();
  });

  it("moving the map moves its attachments' storage to the new project", async () => {
    const mapId = await newMap();
    await saveAttachment(db, owner.id, mapId, "a.bin", bytes("abcd"));
    const target = (await createProjectFor(db, owner.id, "R")).id;
    await moveMapToProject(db, owner.id, mapId, target);
    expect(await projectUsage(db, projectId)).toBe(0);
    expect(await projectUsage(db, target)).toBe(4);
  });

  it("purging the map removes its attachments and their bytes", async () => {
    const mapId = await newMap();
    const f = await saveAttachment(db, owner.id, mapId, "a.bin", bytes("abc"));
    const [row] = await db.select().from(storedFile).where(eq(storedFile.id, f.id));
    await softDeleteMap(db, owner.id, mapId);
    await purgeMap(db, owner.id, mapId);
    expect(await db.select().from(storedFile).where(eq(storedFile.id, f.id))).toHaveLength(0);
    expect(await localOpen(row.ref)).toBeNull();
  });

  it("the sweep marks an unused attachment, keeps it 30 days, then removes it; use again clears the mark", async () => {
    const mapId = await newMap();
    const used = await saveAttachment(db, owner.id, mapId, "used.bin", bytes("u"));
    const loose = await saveAttachment(db, owner.id, mapId, "loose.bin", bytes("l"));
    let nodes = [node(used.id), node(null)];
    const readNodes = async () => nodes;
    const t0 = new Date("2026-12-01T00:00:00Z");
    const rowOf = async (id: string) => (await db.select().from(storedFile).where(eq(storedFile.id, id)))[0];

    await sweepOrphanAttachments(db, readNodes, t0);
    expect((await rowOf(used.id)).orphanSince).toBeNull();
    expect((await rowOf(loose.id)).orphanSince?.getTime()).toBe(t0.getTime());

    await sweepOrphanAttachments(db, readNodes, new Date(t0.getTime() + 29 * DAY));
    expect(await rowOf(loose.id)).toBeTruthy();

    // brought back by undo before the 30 days ran out
    nodes = [node(used.id), node(loose.id)];
    await sweepOrphanAttachments(db, readNodes, new Date(t0.getTime() + 29 * DAY));
    expect((await rowOf(loose.id)).orphanSince).toBeNull();

    nodes = [node(used.id)];
    const t1 = new Date(t0.getTime() + 30 * DAY);
    await sweepOrphanAttachments(db, readNodes, t1);
    await sweepOrphanAttachments(db, readNodes, new Date(t1.getTime() + ORPHAN_KEEP_MS + 1));
    expect(await rowOf(loose.id)).toBeUndefined();
    expect(await rowOf(used.id)).toBeTruthy();
  });

  it("an unused attachment keeps counting toward the quota until the sweep removes it", async () => {
    const mapId = await newMap();
    await saveAttachment(db, owner.id, mapId, "a.bin", bytes("abcdef"));
    const t0 = new Date("2026-12-01T00:00:00Z");
    await sweepOrphanAttachments(db, async () => [node(null)], t0);
    expect(await projectUsage(db, projectId)).toBe(6);
    await sweepOrphanAttachments(db, async () => [node(null)], new Date(t0.getTime() + ORPHAN_KEEP_MS + 1));
    expect(await projectUsage(db, projectId)).toBe(0);
  });

  it("moving a map into a project without room for its attachments is refused", async () => {
    const mapId = await newMap();
    await saveAttachment(db, owner.id, mapId, "a.bin", bytes("abcdef"));
    const target = (await createProjectFor(db, owner.id, "S")).id;
    const other = (await createMap(db, owner.id, { projectId: target, title: "맵", templateKey: "blank" })).id;
    await saveAttachment(db, owner.id, other, "b.bin", bytes("1234"));
    await setSetting(db, STORAGE_QUOTA_KEY, 8);
    await expect(moveMapToProject(db, owner.id, mapId, target)).rejects.toThrow(QUOTA_FULL_MESSAGE);
    expect(await projectUsage(db, projectId)).toBe(6);
  });

  it("a map whose document can't be read keeps its attachments", async () => {
    const mapId = await newMap();
    const f = await saveAttachment(db, owner.id, mapId, "a.bin", bytes("a"));
    const t0 = new Date("2026-12-01T00:00:00Z");
    await sweepOrphanAttachments(db, async () => null, t0);
    await sweepOrphanAttachments(db, async () => null, new Date(t0.getTime() + 60 * DAY));
    expect((await db.select().from(storedFile).where(eq(storedFile.id, f.id)))[0].orphanSince).toBeNull();
  });
});
