import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { meeting, projectMember, storedFile } from "@/server/db/schema";
import { createMeeting } from "@/server/meetings/service";
import { createMap, softDeleteMap } from "@/server/services/maps";
import { setSetting } from "@/server/services/settings";
import { isStorageQuota, openFile, projectUsage, QUOTA_FULL_MESSAGE, removeFilesWhere, saveFile, STORAGE_QUOTA_KEY } from "@/server/storage/files";
import { localOpen } from "@/server/storage/local";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser } from "../helpers/fixtures";

let db: DB;
let dir: string;
let projectId: string;
let owner: SessionUser, viewer: SessionUser, stranger: SessionUser;
const saved = { dir: process.env.FILE_DIR, on: process.env.MEETINGS_ENABLED };

const mk = async (name: string): Promise<SessionUser> => {
  const u = await createUser(db, { username: `${name}_${Math.random().toString(36).slice(2, 7)}` });
  return { id: u.id, username: u.username!, nickname: u.name, role: "user", mustChangePassword: false, theme: "white" };
};
const read = async (s: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(s).arrayBuffer());
const bytes = (n: number) => new Uint8Array(n).fill(7);

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "stored-"));
  process.env.FILE_DIR = dir;
  process.env.MEETINGS_ENABLED = "1";
});
afterAll(async () => {
  for (const [k, v] of [["FILE_DIR", saved.dir], ["MEETINGS_ENABLED", saved.on]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await fs.rm(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  db = await createTestDb();
  owner = await mk("owner");
  viewer = await mk("viewer");
  stranger = await mk("stranger");
  projectId = (await createProjectFor(db, owner.id, "P")).id;
  await db.insert(projectMember).values({ projectId, userId: viewer.id, role: "viewer" });
});

const newMeeting = async () => (await createMeeting(db, owner, { projectId, title: "회의", source: "upload", attendees: [] })).id;

describe("stored files (our storage)", () => {
  it("a project member gets the same bytes back; a stranger gets NOT_FOUND", async () => {
    const meetingId = await newMeeting();
    const f = await saveFile(db, { projectId, kind: "material", meetingId, name: "자료.docx", bytes: new Uint8Array([9, 8, 7]), uploadedBy: owner.id });
    expect(f).toMatchObject({ name: "자료.docx", size: 3, kind: "material" });
    const got = await openFile(db, viewer, f.id);
    expect(got.name).toBe("자료.docx");
    expect([...(await read(got.stream))]).toEqual([9, 8, 7]);
    await expect(openFile(db, stranger, f.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(openFile(db, viewer, crypto.randomUUID())).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuses a file that would pass the project quota, also when two arrive at once", async () => {
    await setSetting(db, STORAGE_QUOTA_KEY, 1000);
    const meetingId = await newMeeting();
    const put = () => saveFile(db, { projectId, kind: "minutes", meetingId, name: "a.md", bytes: bytes(600), uploadedBy: owner.id });
    const both = await Promise.allSettled([put(), put()]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = both.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(failed.reason.message).toBe(QUOTA_FULL_MESSAGE);
    expect(await projectUsage(db, projectId)).toBe(600);
    await expect(put()).rejects.toThrow(QUOTA_FULL_MESSAGE);
  });

  it("a hidden meeting's files and a trashed map's attachments are not found", async () => {
    const meetingId = await newMeeting();
    const mf = await saveFile(db, { projectId, kind: "material", meetingId, name: "m.txt", bytes: bytes(3), uploadedBy: owner.id });
    await db.update(meeting).set({ deletedAt: new Date() }).where(eq(meeting.id, meetingId));
    await expect(openFile(db, viewer, mf.id)).rejects.toMatchObject({ code: "NOT_FOUND" });

    const mapId = (await createMap(db, owner.id, { projectId, title: "맵", templateKey: "blank" })).id;
    const af = await saveFile(db, { projectId, kind: "attachment", mapId, name: "a.bin", bytes: bytes(3), uploadedBy: owner.id });
    expect((await openFile(db, viewer, af.id)).size).toBe(3);
    await softDeleteMap(db, owner.id, mapId);
    await expect(openFile(db, viewer, af.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("removeFilesWhere drops the rows and the bytes", async () => {
    const meetingId = await newMeeting();
    const f = await saveFile(db, { projectId, kind: "material", meetingId, name: "m.txt", bytes: bytes(3), uploadedBy: owner.id });
    const [row] = await db.select().from(storedFile).where(eq(storedFile.id, f.id));
    await removeFilesWhere(db, { meetingId });
    expect(await db.select().from(storedFile).where(eq(storedFile.meetingId, meetingId))).toHaveLength(0);
    expect(await localOpen(row.ref)).toBeNull();
  });

  it("a failed row insert leaves no bytes behind", async () => {
    const before = await fs.readdir(dir, { recursive: true }).catch(() => []);
    await expect(
      saveFile(db, { projectId, kind: "material", meetingId: crypto.randomUUID(), name: "x.txt", bytes: bytes(3), uploadedBy: owner.id }),
    ).rejects.toThrow();
    const after = await fs.readdir(dir, { recursive: true }).catch(() => []);
    expect(after.filter((p) => /[a-f0-9]{32}$/.test(String(p))).length).toBe(before.filter((p) => /[a-f0-9]{32}$/.test(String(p))).length);
  });
});

describe("the admin quota range", () => {
  it("is 100 MiB to 100 GiB, whole bytes", () => {
    expect(isStorageQuota(100 * 1024 * 1024)).toBe(true);
    expect(isStorageQuota(100 * 1024 ** 3)).toBe(true);
    expect(isStorageQuota(1000)).toBe(false);
    expect(isStorageQuota(101 * 1024 ** 3)).toBe(false);
    expect(isStorageQuota(1.5)).toBe(false);
  });
});

describe("GET /api/files/{id}", () => {
  it("sends the original name and safe headers", async () => {
    const mapId = (await createMap(db, owner.id, { projectId, title: "맵", templateKey: "blank" })).id;
    const f = await saveFile(db, { projectId, kind: "attachment", mapId, name: `회의 "최종" 자료.docx`, bytes: bytes(5), uploadedBy: owner.id });
    vi.doMock("@/server/auth/session", async (orig) => ({ ...(await orig<object>()), requireUser: async () => viewer }));
    vi.doMock("@/server/runtime", async (orig) => ({ ...(await orig<object>()), getRuntime: () => ({ db }) }));
    vi.resetModules();
    const route = await import("@/app/api/files/[id]/route");
    const res = await route.GET(new Request("http://x/api/files/" + f.id), { params: Promise.resolve({ id: f.id }) });
    vi.doUnmock("@/server/auth/session");
    vi.doUnmock("@/server/runtime");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(decodeURIComponent(res.headers.get("Content-Disposition")!.split("filename*=UTF-8''")[1])).toBe("회의 _최종_ 자료.docx");
    expect((await res.arrayBuffer()).byteLength).toBe(5);
  });
});
