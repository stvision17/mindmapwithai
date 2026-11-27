import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as Y from "yjs";
import type { DB } from "@/server/db/client";
import { map, projectMember } from "@/server/db/schema";
import { createAuth } from "@/server/auth/auth";
import { signCollabToken } from "@/server/collab/auth";
import { createMap } from "@/server/services/maps";
import { createVersion, listVersions, restoreVersion } from "@/server/services/versions";
import { addChild } from "@/lib/mindmap/doc";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser } from "../helpers/fixtures";
import { TEST_SECRET, docTexts, rootOf, startCollab, storedTexts, waitFor, type CollabTestEnv } from "../helpers/collab";

let db: DB;
let env: CollabTestEnv;
let owner: { id: string };
let viewer: { id: string };
let mapId: string;

const mk = (name: string) => createUser(db, { username: `${name}_${Math.random().toString(36).slice(2, 7)}` });

/** Edits the stored document directly (no live server involved). */
async function editStored(text: string) {
  const [r] = await db.select({ ydoc: map.ydoc }).from(map).where(eq(map.id, mapId));
  const d = new Y.Doc();
  Y.applyUpdate(d, r.ydoc!);
  addChild(d, rootOf(d), text);
  await db.update(map).set({ ydoc: Buffer.from(Y.encodeStateAsUpdate(d)) }).where(eq(map.id, mapId));
}

beforeEach(async () => {
  db = await createTestDb();
  const auth = createAuth(db, { secret: TEST_SECRET, baseURL: "http://localhost:9194" });
  owner = await mk("owner");
  viewer = await mk("viewer");
  const p = await createProjectFor(db, owner.id, "P");
  await db.insert(projectMember).values({ projectId: p.id, userId: viewer.id, role: "viewer" });
  mapId = (await createMap(db, owner.id, { projectId: p.id, title: "M", templateKey: "blank" })).id;
  env = await startCollab({ db, auth });
});

afterEach(async () => {
  await env.close();
});

describe("versions", () => {
  it("restoreVersion brings back old tree and keeps a pre-restore version", async () => {
    const v1 = await createVersion(db, mapId, owner.id, "v1");
    await editStored("later");
    expect(await storedTexts(db, mapId)).toContain("later");

    await restoreVersion(db, env.handle, owner.id, v1.id);

    const texts = await storedTexts(db, mapId);
    expect(texts).not.toContain("later");
    expect(texts).toEqual(["M"]);
    const list = await listVersions(db, owner.id, mapId);
    expect(list.map((v) => v.label)).toEqual(["복원 전 자동 저장", "v1"]);
    expect("snapshot" in list[0]).toBe(false);
    expect(list[0].createdBy).toBe(owner.id);
  });

  it("restore replaces the live document for connected clients and snapshots live state", async () => {
    const v1 = await createVersion(db, mapId, owner.id, "v1");
    const c = env.connect(signCollabToken(TEST_SECRET, owner.id), mapId);
    await waitFor(() => c.provider.isSynced, 8000, "synced");
    addChild(c.doc, rootOf(c.doc), "live-edit");
    // wait until the server has the edit in memory (not necessarily stored yet)
    await waitFor(() => {
      const live = env.handle.getLiveState(mapId);
      return live && docTexts(live).includes("live-edit");
    }, 8000, "server received edit");

    await restoreVersion(db, env.handle, owner.id, v1.id);

    expect(await storedTexts(db, mapId)).toEqual(["M"]);
    await waitFor(() => !docTexts(c.doc).includes("live-edit"), 8000, "client got restored tree");
    expect(docTexts(c.doc)).toEqual(["M"]);
    const [pre] = await listVersions(db, owner.id, mapId);
    expect(pre.label).toBe("복원 전 자동 저장");
    // the pre-restore snapshot holds the live edit even though it may not have been stored yet
    const { mapVersion } = await import("@/server/db/schema");
    const [row] = await db.select().from(mapVersion).where(eq(mapVersion.id, pre.id));
    expect(docTexts(row.snapshot)).toContain("live-edit");
    // the client can keep editing on top of the restored tree
    addChild(c.doc, rootOf(c.doc), "after-restore");
    await waitFor(async () => (await storedTexts(db, mapId)).includes("after-restore"), 8000, "post-restore edit stored");
  }, 30_000);

  it("viewer cannot restore", async () => {
    const v1 = await createVersion(db, mapId, owner.id, "v1");
    await expect(restoreVersion(db, env.handle, viewer.id, v1.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(createVersion(db, mapId, viewer.id, "x")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await listVersions(db, viewer.id, mapId)).map((v) => v.label)).toEqual(["v1"]);
  });
});
