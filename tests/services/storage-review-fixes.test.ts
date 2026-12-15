import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { projectMember, storageConnection, storedFile } from "@/server/db/schema";
import { seal } from "@/server/crypto/secretBox";
import { download, setGoogleFetch } from "@/server/storage/google";
import { disconnect, finishConnect, startConnect } from "@/server/storage/connect";
import { openFile, saveFile } from "@/server/storage/files";
import { projectStorage } from "@/server/storage/project";
import { storageErrorText } from "@/lib/storageErrors";
import { createTestDb } from "../helpers/testDb";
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
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "fixes-"));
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

const stateOf = (url: string) => new URL(url).searchParams.get("state")!;
const connectProject = async (u: SessionUser) => finishConnect(db, u, { state: stateOf(await startConnect(db, u, { kind: "project", projectId })), code: "c" });
const put = async (m: string, text = "hello") =>
  saveFile(db, { projectId, kind: "material", meetingId: m, name: "a.md", bytes: new TextEncoder().encode(text), uploadedBy: editor.id });
const read = async (s: ReadableStream<Uint8Array>) => Buffer.from(await new Response(s).arrayBuffer()).toString();
const projectConn = async () => (await db.select().from(storageConnection).where(eq(storageConnection.projectId, projectId))).find((c) => c.status !== "retired")!;

describe("storage phase 2 review fixes", () => {
  it("C1: 「연결 끊기」 on my personal drive never revokes Google's grant (project storage on the same account keeps working)", async () => {
    await connectProject(owner);
    await finishConnect(db, owner, { state: stateOf(await startConnect(db, owner, { kind: "personal" })), code: "c" });
    const [mine] = await db.select().from(storageConnection).where(eq(storageConnection.ownerUserId, owner.id));
    const personal = (await db.select().from(storageConnection).where(eq(storageConnection.ownerUserId, owner.id))).find((c) => c.projectId === null)!;
    expect(mine).toBeTruthy();
    await disconnect(db, owner, personal.id);
    expect(g.calls.some((c) => c.url.startsWith("https://oauth2.googleapis.com/revoke"))).toBe(false);
  });

  it("C2: reconnecting with the same Google account brings the earlier files back", async () => {
    await connectProject(owner);
    const m = await newMeeting(db, owner, projectId, { status: "done" });
    const f = await put(m, "before");
    const c = await projectConn();
    await db.update(storageConnection).set({ status: "broken" }).where(eq(storageConnection.id, c.id));
    await connectProject(owner);
    expect(await read((await openFile(db, viewer, f.id)).stream)).toBe("before");
    const [row] = await db.select().from(storedFile).where(eq(storedFile.id, f.id));
    expect(row.connectionId).toBe((await projectConn()).id);
  });

  it("I1: access removed while the token is still cached → one refresh, then the reconnect message (download and upload)", async () => {
    await connectProject(owner);
    const m = await newMeeting(db, owner, projectId, { status: "done" });
    const f = await put(m);
    g.state.deadAccess.add("access-1");
    g.state.revoked = true;
    await expect(openFile(db, viewer, f.id)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("다시 연결") });
    await expect(put(m)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("다시 연결") });
    expect((await projectConn()).status).toBe("broken");
  });

  it("I3: a consent without drive.file stores nothing and says why", async () => {
    g.state.scope = "openid https://www.googleapis.com/auth/userinfo.email";
    await expect(connectProject(owner)).rejects.toMatchObject({ message: "구글 드라이브 접근을 허용해 주세요" });
    expect(await db.select().from(storageConnection)).toHaveLength(0);
  });

  it("I4: a project folder deleted in Drive is made again on the next upload", async () => {
    await connectProject(owner);
    const c = await projectConn();
    g.files.delete(c.folderId!);
    const m = await newMeeting(db, owner, projectId, { status: "done" });
    const f = await put(m);
    const [row] = await db.select().from(storedFile).where(eq(storedFile.id, f.id));
    const now = await projectConn();
    expect(now.folderId).not.toBe(c.folderId);
    expect(g.files.get(row.ref)!.parents).toEqual([now.folderId]);
  });

  it("security: a connection works only while its owner can still manage the project", async () => {
    await connectProject(editor);
    await db.update(projectMember).set({ role: "viewer" }).where(eq(projectMember.userId, editor.id));
    const m = await newMeeting(db, owner, projectId, { status: "done" });
    await expect(put(m)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await projectStorage(db, owner, projectId)).toMatchObject({ kind: "google", status: "broken" });
  });

  it("minor: only managers see the connected Google email", async () => {
    await connectProject(owner);
    expect(await projectStorage(db, owner, projectId)).toMatchObject({ email: "kim@example.com" });
    expect(await projectStorage(db, viewer, projectId)).toMatchObject({ email: null });
  });

  it("focus 4: a file with no declared size still stops at the limit", async () => {
    g.add({ id: "nosizeabcdef", name: "x.bin", mimeType: "application/octet-stream", bytes: new Uint8Array(10_000_000), noSize: true });
    await expect(download("t", "nosizeabcdef", 9_000_000)).rejects.toThrow("파일이 너무 커요 (최대 9MB)");
  });

  it("minor: settings pages show only known error codes", () => {
    expect(storageErrorText("denied")).toBe("구글 드라이브 연결을 취소했어요");
    expect(storageErrorText("가짜 공지: 여기로 송금하세요")).toBeNull();
    expect(storageErrorText(undefined)).toBeNull();
  });
});
