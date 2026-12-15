import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { projectMember, storageConnection, storageConnectState } from "@/server/db/schema";
import { setGoogleFetch } from "@/server/storage/google";
import { disconnect, finishConnect, startConnect } from "@/server/storage/connect";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser, grantFeatures } from "../helpers/fixtures";
import { fakeGoogle } from "../helpers/fakeGoogle";

const ENV = { GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "cs", GOOGLE_API_KEY: "k", GOOGLE_APP_ID: "1", STORAGE_SECRET: "s", APP_URL: "https://mindmap.example" };
const saved: Record<string, string | undefined> = {};
let g: ReturnType<typeof fakeGoogle>;
let db: DB;
let owner: SessionUser, viewer: SessionUser, other: SessionUser;
let projectId: string;

const mk = async (name: string): Promise<SessionUser> => {
  const u = await createUser(db, { username: `${name}_${Math.random().toString(36).slice(2, 7)}` });
  return { id: u.id, username: u.username!, nickname: u.name, role: "user", mustChangePassword: false, theme: "white" };
};
const stateOf = (url: string) => new URL(url).searchParams.get("state")!;

beforeEach(async () => {
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  g = fakeGoogle();
  setGoogleFetch(g.fetch);
  db = await createTestDb();
  owner = await mk("owner");
  viewer = await mk("viewer");
  other = await mk("other");
  projectId = (await createProjectFor(db, owner.id, "영업팀")).id;
  await db.insert(projectMember).values({ projectId, userId: viewer.id, role: "viewer" });
});
afterEach(() => {
  for (const k of Object.keys(ENV)) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  setGoogleFetch(null);
});

describe("connecting Google Drive", () => {
  it("needs the storage bundle; a project needs manage access", async () => {
    await grantFeatures(db, owner.id, { storage: false });
    await expect(startConnect(db, owner, { kind: "personal" })).rejects.toMatchObject({ code: "FEATURE_OFF", message: "저장소 연결 권한이 없어요. 관리자에게 요청하세요" });
    await expect(startConnect(db, viewer, { kind: "project", projectId })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("a personal connection is stored sealed and returns to the settings page", async () => {
    const url = await startConnect(db, owner, { kind: "personal" });
    expect(await finishConnect(db, owner, { state: stateOf(url), code: "c" })).toEqual({ redirect: "/settings#storage" });
    const [c] = await db.select().from(storageConnection).where(eq(storageConnection.ownerUserId, owner.id));
    expect(c).toMatchObject({ provider: "google", projectId: null, accountEmail: "kim@example.com", status: "ok" });
    expect(c.refreshToken.startsWith("v1.")).toBe(true);
  });

  it("a state works once, for its own user, for 10 minutes", async () => {
    const url = await startConnect(db, owner, { kind: "personal" });
    await expect(finishConnect(db, other, { state: stateOf(url), code: "c" })).rejects.toMatchObject({ message: "연결을 다시 시작해 주세요" });
    await finishConnect(db, owner, { state: stateOf(url), code: "c" });
    await expect(finishConnect(db, owner, { state: stateOf(url), code: "c" })).rejects.toMatchObject({ message: "연결을 다시 시작해 주세요" });
    const late = await startConnect(db, owner, { kind: "personal" });
    await db.update(storageConnectState).set({ expiresAt: new Date(Date.now() - 1) }).where(eq(storageConnectState.id, stateOf(late)));
    await expect(finishConnect(db, owner, { state: stateOf(late), code: "c" })).rejects.toMatchObject({ message: "연결을 다시 시작해 주세요" });
    await expect(finishConnect(db, owner, { state: "not-a-state", code: "c" })).rejects.toMatchObject({ message: "연결을 다시 시작해 주세요" });
  });

  it("a project connection makes the project's folder and replaces an earlier one", async () => {
    for (let i = 0; i < 2; i++) {
      const url = await startConnect(db, owner, { kind: "project", projectId });
      expect(await finishConnect(db, owner, { state: stateOf(url), code: "c" })).toEqual({ redirect: `/projects/${projectId}/settings#storage` });
    }
    const rows = await db.select().from(storageConnection).where(eq(storageConnection.projectId, projectId));
    expect(rows.map((r) => r.status).sort()).toEqual(["ok", "retired"]);
    const live = rows.find((r) => r.status === "ok")!;
    const folder = g.files.get(live.folderId!)!;
    expect(folder.name).toBe("영업팀");
    expect(g.files.get(folder.parents[0])!.name).toBe("STVISION 마인드맵");
  });

  it("disconnecting retires (Google's grant is kept for project connections); someone else's is not found", async () => {
    const url = await startConnect(db, owner, { kind: "personal" });
    await finishConnect(db, owner, { state: stateOf(url), code: "c" });
    const [c] = await db.select().from(storageConnection).where(and(eq(storageConnection.ownerUserId, owner.id)));
    await expect(disconnect(db, other, c.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await disconnect(db, owner, c.id);
    expect((await db.select().from(storageConnection).where(eq(storageConnection.id, c.id)))[0].status).toBe("retired");
    expect(g.calls.some((x) => x.url.startsWith("https://oauth2.googleapis.com/revoke"))).toBe(false);
  });
});
