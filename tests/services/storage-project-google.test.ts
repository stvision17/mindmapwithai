import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { storageConnection, storedFile } from "@/server/db/schema";
import { seal } from "@/server/crypto/secretBox";
import { setGoogleFetch } from "@/server/storage/google";
import { openFile, projectUsage, removeFile, saveFile } from "@/server/storage/files";
import { projectStorage, switchToLocalStorage } from "@/server/storage/project";
import { createTestDb } from "../helpers/testDb";
import { grantFeatures } from "../helpers/fixtures";
import { meetingFixture, newMeeting } from "../helpers/meetings";
import { fakeGoogle } from "../helpers/fakeGoogle";

const ENV = { GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "cs", GOOGLE_API_KEY: "k", GOOGLE_APP_ID: "1", STORAGE_SECRET: "s", APP_URL: "https://m.example" };
const saved: Record<string, string | undefined> = {};
let g: ReturnType<typeof fakeGoogle>;
let db: DB;
let owner: SessionUser, editor: SessionUser, viewer: SessionUser;
let projectId: string;
let dir: string;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "projg-"));
});
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  for (const [k, v] of Object.entries({ ...ENV, FILE_DIR: dir })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  g = fakeGoogle();
  setGoogleFetch(g.fetch);
  db = await createTestDb();
  ({ owner, editor, viewer, projectId } = await meetingFixture(db));
});
afterEach(() => {
  for (const k of [...Object.keys(ENV), "FILE_DIR"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  setGoogleFetch(null);
});

/** The project's storage connected to the owner's drive, with its folder. */
async function onGoogle() {
  g.add({ id: "projfolder001", name: "P", mimeType: "application/vnd.google-apps.folder", bytes: new Uint8Array() });
  const [c] = await db
    .insert(storageConnection)
    .values({
      provider: "google",
      ownerUserId: owner.id,
      projectId,
      accountEmail: "owner@example.com",
      refreshToken: seal("refresh-1"),
      accessToken: seal("access-1"),
      accessExpiresAt: new Date(Date.now() + 3_600_000),
      folderId: "projfolder001",
      status: "ok",
    })
    .returning();
  return c;
}
const read = async (s: ReadableStream<Uint8Array>) => Buffer.from(await new Response(s).arrayBuffer()).toString();
const put = async (meetingId: string, text = "hello") =>
  saveFile(db, { projectId, kind: "material", meetingId, name: "a.md", bytes: new TextEncoder().encode(text), uploadedBy: editor.id });

describe("a project's storage on Google Drive", () => {
  it("files go to the project folder in Drive, come back from it, go to Drive's trash, and take none of our quota", async () => {
    const c = await onGoogle();
    const m = await newMeeting(db, owner, projectId, { status: "done" });
    const f = await put(m);
    const [row] = await db.select().from(storedFile).where(eq(storedFile.id, f.id));
    expect(row).toMatchObject({ driver: "google", connectionId: c.id });
    expect(g.files.get(row.ref)!.parents).toEqual(["projfolder001"]);
    expect(await projectUsage(db, projectId)).toBe(0);
    expect(await read((await openFile(db, viewer, f.id)).stream)).toBe("hello");
    await removeFile(db, f.id);
    expect(g.files.get(row.ref)!.trashed).toBe(true);
    expect(await fs.readdir(dir).catch(() => [])).toEqual([]);
  });

  it("when whoever connected it loses the storage bundle, new files are refused and nothing lands on our disk", async () => {
    await onGoogle();
    await grantFeatures(db, owner.id, { storage: false });
    const m = await newMeeting(db, owner, projectId, { status: "done" });
    await expect(put(m)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("님이 다시 연결하거나") });
    expect(await db.select().from(storedFile)).toHaveLength(0);
  });

  it("a revoked grant breaks the connection: new files refused, the project shows it broken", async () => {
    const c = await onGoogle();
    await db.update(storageConnection).set({ accessExpiresAt: new Date(Date.now() - 1000) }).where(eq(storageConnection.id, c.id));
    g.state.revoked = true;
    const m = await newMeeting(db, owner, projectId, { status: "done" });
    await expect(put(m)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await projectStorage(db, viewer, projectId)).toMatchObject({ kind: "google", status: "broken", canManage: false });
  });

  it("back to our storage: new files are ours, the earlier Drive file still downloads; view access can't switch", async () => {
    await onGoogle();
    const m = await newMeeting(db, owner, projectId, { status: "done" });
    const before = await put(m, "drive");
    await expect(switchToLocalStorage(db, viewer, projectId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await switchToLocalStorage(db, editor, projectId);
    expect(await projectStorage(db, editor, projectId)).toEqual({ kind: "local", canManage: true });
    const after = await put(m, "ours");
    expect((await db.select().from(storedFile).where(eq(storedFile.id, after.id)))[0].driver).toBe("local");
    expect(await read((await openFile(db, viewer, before.id)).stream)).toBe("drive");
  });
});
