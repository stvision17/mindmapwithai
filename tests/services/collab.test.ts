import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { mapActivity, mapMember, mapVersion, projectMember, user } from "@/server/db/schema";
import { createAuth, type Auth } from "@/server/auth/auth";
import { authenticateCollab, signCollabToken } from "@/server/collab/auth";
import { emitUserBanned } from "@/server/events";
import { createMap } from "@/server/services/maps";
import { createActiveUser, resetPassword } from "@/server/services/accounts";
import { removeMember, setMemberRole, softDeleteProject } from "@/server/services/projects";
import { addChild } from "@/lib/mindmap/doc";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser } from "../helpers/fixtures";
import { TEST_SECRET, rootOf, startCollab, storedTexts, waitFor, type CollabTestEnv } from "../helpers/collab";

let db: DB;
let auth: Auth;
let env: CollabTestEnv;
let owner: { id: string };
let editor: { id: string };
let viewer: { id: string };
let stranger: { id: string };
let projectId: string;
let mapId: string;

const mk = (name: string) => createUser(db, { username: `${name}_${Math.random().toString(36).slice(2, 7)}` });
const tokenFor = (userId: string, now?: number) => signCollabToken(TEST_SECRET, userId, now);

beforeEach(async () => {
  db = await createTestDb();
  auth = createAuth(db, { secret: TEST_SECRET, baseURL: "http://localhost:9194" });
  owner = await mk("owner");
  editor = await mk("editor");
  viewer = await mk("viewer");
  stranger = await mk("stranger");
  const p = await createProjectFor(db, owner.id, "P");
  projectId = p.id;
  await db.insert(projectMember).values([
    { projectId, userId: editor.id, role: "editor" },
    { projectId, userId: viewer.id, role: "viewer" },
  ]);
  mapId = (await createMap(db, owner.id, { projectId, title: "M", templateKey: "blank" })).id;
  env = await startCollab({ db, auth });
});

afterEach(async () => {
  await env.close();
});

const synced = (c: { provider: { isSynced: boolean } }) => waitFor(() => c.provider.isSynced, 8000, "synced");

describe("authenticateCollab", () => {
  it("rejects tampered, expired and foreign-document tokens", async () => {
    const good = tokenFor(editor.id);
    await expect(authenticateCollab(db, auth, { token: good, documentName: `map:${mapId}` })).resolves.toMatchObject({
      userId: editor.id,
      readOnly: false,
    });
    const tampered = good.slice(0, -2) + (good.endsWith("A") ? "BB" : "AA");
    await expect(authenticateCollab(db, auth, { token: tampered, documentName: `map:${mapId}` })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    const expired = tokenFor(editor.id, Date.now() - 6 * 60_000);
    await expect(authenticateCollab(db, auth, { token: expired, documentName: `map:${mapId}` })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await expect(authenticateCollab(db, auth, { token: good, documentName: `other:${mapId}` })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(authenticateCollab(db, auth, { token: tokenFor(viewer.id), documentName: `map:${mapId}` })).resolves.toMatchObject({
      readOnly: true,
    });
  });
});

describe("collab server", () => {
  it("editor edit is persisted", async () => {
    const c = env.connect(tokenFor(editor.id), mapId);
    await synced(c);
    addChild(c.doc, rootOf(c.doc), "from-editor");
    await waitFor(async () => (await storedTexts(db, mapId)).includes("from-editor"), 8000, "editor edit stored");
    const acts = await db
      .select()
      .from(mapActivity)
      .where(and(eq(mapActivity.mapId, mapId), eq(mapActivity.userId, editor.id), eq(mapActivity.kind, "edited")));
    expect(acts).toHaveLength(1);
  }, 20_000);

  it("viewer connection is read-only", async () => {
    const v = env.connect(tokenFor(viewer.id), mapId);
    const e = env.connect(tokenFor(editor.id), mapId);
    await synced(v);
    await synced(e);
    expect(v.scope).toBe("readonly");
    addChild(v.doc, rootOf(v.doc), "from-viewer");
    addChild(e.doc, rootOf(e.doc), "from-editor");
    await waitFor(async () => (await storedTexts(db, mapId)).includes("from-editor"), 8000, "editor edit stored");
    await env.settle();
    const texts = await storedTexts(db, mapId);
    expect(texts).toContain("from-editor");
    expect(texts).not.toContain("from-viewer");
    const acts = await db.select().from(mapActivity).where(and(eq(mapActivity.mapId, mapId), eq(mapActivity.userId, viewer.id)));
    expect(acts).toHaveLength(0);
  }, 30_000);

  it("no access is rejected", async () => {
    const c = env.connect(tokenFor(stranger.id), mapId);
    await waitFor(() => c.authFailed, 8000, "authenticationFailed");
    expect(c.provider.isSynced).toBe(false);
  }, 20_000);

  it("banned user is disconnected", async () => {
    const token = tokenFor(editor.id);
    const c = env.connect(token, mapId);
    const o = env.connect(tokenFor(owner.id), mapId);
    await synced(c);
    await synced(o);
    await db.update(user).set({ banned: true }).where(eq(user.id, editor.id));
    emitUserBanned(editor.id);
    await waitFor(() => c.disconnects > 0, 8000, "socket disconnect");
    // the auto-reconnect with the same token is refused
    await waitFor(() => c.authFailed, 8000, "authenticationFailed on reconnect");
    const again = env.connect(token, mapId);
    await waitFor(() => again.authFailed, 8000, "fresh connection rejected");
    expect(o.disconnects).toBe(0);
  }, 30_000);

  it("admin password reset disconnects the user's live sockets and refuses reconnects", async () => {
    const r = await createActiveUser(db, auth, { username: `rp_${Math.random().toString(36).slice(2, 7)}`, nickname: "r", password: "password-1234" });
    await db.insert(projectMember).values({ projectId, userId: r.userId, role: "editor" });
    const c = env.connect(tokenFor(r.userId), mapId);
    const o = env.connect(tokenFor(owner.id), mapId);
    await synced(c);
    await synced(o);
    await resetPassword(db, auth, owner.id, r.userId);
    await waitFor(() => c.disconnects > 0, 8000, "socket disconnect");
    const again = env.connect(tokenFor(r.userId), mapId);
    await waitFor(() => again.authFailed, 8000, "reconnect rejected until the password is changed");
    expect(o.disconnects).toBe(0);
  }, 30_000);

  it("removed member is disconnected and cannot reconnect", async () => {
    const c = env.connect(tokenFor(editor.id), mapId);
    const o = env.connect(tokenFor(owner.id), mapId);
    await synced(c);
    await synced(o);
    await removeMember(db, owner.id, projectId, editor.id);
    await waitFor(() => c.disconnects > 0, 8000, "socket disconnect");
    const again = env.connect(tokenFor(editor.id), mapId);
    await waitFor(() => again.authFailed, 8000, "reconnect rejected");
    expect(o.disconnects).toBe(0);
  }, 30_000);

  it("demoted to viewer reconnects read-only", async () => {
    const c = env.connect(tokenFor(editor.id), mapId);
    const o = env.connect(tokenFor(owner.id), mapId);
    await synced(c);
    await synced(o);
    expect(c.scope).toBe("read-write");
    await setMemberRole(db, owner.id, projectId, editor.id, "viewer");
    await waitFor(() => c.disconnects > 0, 8000, "socket disconnect");
    c.destroy();
    const again = env.connect(tokenFor(editor.id), mapId);
    await synced(again);
    expect(again.scope).toBe("readonly");
    addChild(again.doc, rootOf(again.doc), "demoted-edit");
    addChild(o.doc, rootOf(o.doc), "owner-edit");
    await waitFor(async () => (await storedTexts(db, mapId)).includes("owner-edit"), 8000, "owner edit stored");
    await env.settle();
    const texts = await storedTexts(db, mapId);
    expect(texts).toContain("owner-edit");
    expect(texts).not.toContain("demoted-edit");
  }, 30_000);

  it("banned user's still-valid token is rejected", async () => {
    const token = tokenFor(editor.id);
    await db.update(user).set({ banned: true }).where(eq(user.id, editor.id));
    const c = env.connect(token, mapId);
    await waitFor(() => c.authFailed, 8000, "authenticationFailed");
    expect(c.provider.isSynced).toBe(false);
  }, 20_000);

  it("map-only invitee is disconnected when the project is soft-deleted", async () => {
    const invitee = await mk("invitee");
    await db.insert(mapMember).values({ mapId, userId: invitee.id, role: "editor" });
    const c = env.connect(tokenFor(invitee.id), mapId);
    await synced(c);
    expect(c.scope).toBe("read-write");
    await softDeleteProject(db, owner.id, projectId);
    await waitFor(() => c.disconnects > 0, 8000, "socket disconnect");
    const again = env.connect(tokenFor(invitee.id), mapId);
    await waitFor(() => again.authFailed, 8000, "reconnect rejected");
  }, 30_000);

  it("access change for another project leaves the connection alone", async () => {
    const c = env.connect(tokenFor(editor.id), mapId);
    await synced(c);
    const other = await createProjectFor(db, owner.id, "Other");
    await db.insert(projectMember).values({ projectId: other.id, userId: editor.id, role: "editor" });
    await removeMember(db, owner.id, other.id, editor.id);
    // a disconnect would be immediate; give it a moment, then prove the session still edits
    addChild(c.doc, rootOf(c.doc), "still-here");
    await waitFor(async () => (await storedTexts(db, mapId)).includes("still-here"), 8000, "edit stored");
    expect(c.disconnects).toBe(0);
  }, 20_000);
});

describe("auto version", () => {
  it("long editing session creates one auto version", async () => {
    await env.close();
    let now = 1_000_000;
    env = await startCollab({ db, auth, autoVersionIntervalMs: 10 * 60_000, now: () => now });
    const c = env.connect(tokenFor(editor.id), mapId);
    await synced(c);
    addChild(c.doc, rootOf(c.doc), "first");
    await waitFor(async () => (await storedTexts(db, mapId)).includes("first"), 8000, "first stored");
    expect(await db.select().from(mapVersion).where(eq(mapVersion.mapId, mapId))).toHaveLength(0);
    now += 11 * 60_000;
    addChild(c.doc, rootOf(c.doc), "eleven-minutes-later");
    await waitFor(async () => (await db.select().from(mapVersion).where(eq(mapVersion.mapId, mapId))).length > 0, 8000, "auto version");
    const versions = await db.select().from(mapVersion).where(eq(mapVersion.mapId, mapId));
    expect(versions).toHaveLength(1);
    expect(versions[0].label).toBe("자동 저장");
  }, 30_000);
});
