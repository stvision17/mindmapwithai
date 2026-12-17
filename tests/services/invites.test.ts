import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { createTestDb } from "../helpers/testDb";
import { createMapRow, createProjectFor, createUser } from "../helpers/fixtures";
import type { DB } from "@/server/db/client";
import { map, mapMember, projectMember, signupInvite, user } from "@/server/db/schema";
import { createAuth, type Auth } from "@/server/auth/auth";
import { getMapAccess } from "@/server/authz/permissions";
import { signUp } from "@/server/services/accounts";
import { onAccessChanged } from "@/server/events";
import { MEETING_AI_USER_ID } from "@/server/meetings/system-user";
import { getProjectRole } from "@/server/services/projects";
import {
  consumeSignupInvite,
  createSignupInvite,
  inviteToMap,
  inviteToProject,
  removeMapInvite,
  searchUsers,
} from "@/server/services/invites";

let db: DB;
let auth: Auth;

beforeAll(async () => {
  db = await createTestDb();
  auth = createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:9194" });
});

const pw = { password: "password-1234", nickname: "닉" };

describe("getMapAccess", () => {
  it("map-only invitee sees only that map", async () => {
    const owner = await createUser(db, { username: "ma_owner" });
    const guest = await createUser(db, { username: "ma_guest" });
    const p = await createProjectFor(db, owner.id, "P");
    const m1 = await createMapRow(db, p.id, owner.id);
    const m2 = await createMapRow(db, p.id, owner.id);
    await inviteToMap(db, owner.id, m1.id, "ma_guest", "viewer");
    expect((await getMapAccess(db, guest.id, m1.id))?.level).toBe("viewer");
    expect(await getMapAccess(db, guest.id, m2.id)).toBeNull();
    expect((await getMapAccess(db, owner.id, m2.id))?.level).toBe("owner");
  });

  it("deleted map, banned and pending users get null (admin excepted for deletion)", async () => {
    const owner = await createUser(db, { username: "gd_owner" });
    const admin = await createUser(db, { username: "gd_admin", role: "admin" });
    const p = await createProjectFor(db, owner.id, "P");
    const m = await createMapRow(db, p.id, owner.id);
    expect((await getMapAccess(db, admin.id, m.id))?.level).toBe("admin");
    await db.update(map).set({ deletedAt: new Date() }).where(eq(map.id, m.id));
    expect(await getMapAccess(db, owner.id, m.id)).toBeNull();
    expect((await getMapAccess(db, admin.id, m.id))?.isAdmin).toBe(true);
    await db.update(map).set({ deletedAt: null }).where(eq(map.id, m.id));
    await db.update(user).set({ banned: true }).where(eq(user.id, owner.id));
    expect(await getMapAccess(db, owner.id, m.id)).toBeNull();
    await db.update(user).set({ banned: false, status: "pending" }).where(eq(user.id, owner.id));
    expect(await getMapAccess(db, owner.id, m.id)).toBeNull();
  });
});

describe("invites", () => {
  it("editor cannot invite", async () => {
    const owner = await createUser(db, { username: "ei_owner" });
    const ed = await createUser(db, { username: "ei_editor" });
    await createUser(db, { username: "ei_target" });
    const p = await createProjectFor(db, owner.id, "P");
    await inviteToProject(db, owner.id, p.id, "ei_editor", "editor");
    const m = await createMapRow(db, p.id, owner.id);
    await expect(inviteToProject(db, ed.id, p.id, "ei_target", "viewer")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(inviteToMap(db, ed.id, m.id, "ei_target", "viewer")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(createSignupInvite(db, ed.id, { projectId: p.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("inviteToProject adds then updates the role", async () => {
    const owner = await createUser(db, { username: "ip_owner" });
    const t = await createUser(db, { username: "ip_target" });
    const p = await createProjectFor(db, owner.id, "P");
    await inviteToProject(db, owner.id, p.id, "ip_target", "viewer");
    expect(await getProjectRole(db, t.id, p.id)).toBe("viewer");
    await inviteToProject(db, owner.id, p.id, "ip_target", "editor");
    expect(await getProjectRole(db, t.id, p.id)).toBe("editor");
  });

  it("cannot invite into personal project map", async () => {
    const owner = await createUser(db, { username: "pp_owner" });
    await createUser(db, { username: "pp_target" });
    const p = await createProjectFor(db, owner.id, "개인", true);
    const m = await createMapRow(db, p.id, owner.id);
    await expect(inviteToMap(db, owner.id, m.id, "pp_target", "viewer")).rejects.toMatchObject({
      code: "PERSONAL_PROJECT",
    });
  });

  it("removeMapInvite revokes access and emits access:changed", async () => {
    const owner = await createUser(db, { username: "rm_owner" });
    const g = await createUser(db, { username: "rm_guest" });
    const p = await createProjectFor(db, owner.id, "P");
    const m = await createMapRow(db, p.id, owner.id);
    await inviteToMap(db, owner.id, m.id, "rm_guest", "editor");
    const seen: unknown[] = [];
    const off = onAccessChanged((c) => seen.push(c));
    await removeMapInvite(db, owner.id, m.id, g.id);
    off();
    expect(seen).toContainEqual({ userId: g.id, mapId: m.id });
    expect(await getMapAccess(db, g.id, m.id)).toBeNull();
    expect(await db.select().from(mapMember).where(eq(mapMember.mapId, m.id))).toHaveLength(0);
  });

  it("searchUsers excludes pending users", async () => {
    await createUser(db, { username: "srch_active" });
    await createUser(db, { username: "srch_pending", status: "pending" });
    const rows = await searchUsers(db, "srch_");
    expect(rows.map((r) => r.username)).toEqual(["srch_active"]);
    expect(await searchUsers(db, "")).toEqual([]);
  });

  it("meeting-ai is hidden from searchUsers and cannot be invited by username", async () => {
    expect((await searchUsers(db, "meeting")).map((r) => r.id)).not.toContain(MEETING_AI_USER_ID);
    expect((await searchUsers(db, "m", 50)).map((r) => r.id)).not.toContain(MEETING_AI_USER_ID);
    const owner = await createUser(db, { username: "mai_owner" });
    const p = await createProjectFor(db, owner.id, "P");
    const m = await createMapRow(db, p.id, owner.id);
    await expect(inviteToProject(db, owner.id, p.id, "meeting-ai", "viewer")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(inviteToMap(db, owner.id, m.id, "meeting-ai", "viewer")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await getProjectRole(db, MEETING_AI_USER_ID, p.id)).toBeNull();
  });
});

describe("signup invites", () => {
  it("signup invite activates account and joins project", async () => {
    const owner = await createUser(db, { username: "si_owner", role: "admin" });
    const p = await createProjectFor(db, owner.id, "P");
    const { token, url } = await createSignupInvite(db, owner.id, { projectId: p.id, role: "viewer" });
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
    expect(url.endsWith(`/invite/${token}`)).toBe(true);
    const r = await signUp(db, auth, { ...pw, username: "si_new", inviteToken: token });
    expect(r.status).toBe("active");
    const [row] = await db.select().from(user).where(eq(user.id, r.userId));
    expect(row.status).toBe("active");
    expect(await getProjectRole(db, r.userId, p.id)).toBe("viewer");
    const memberships = await db.select().from(projectMember).where(eq(projectMember.userId, r.userId));
    expect(memberships.length).toBe(2); // personal + invited
  });

  it("expired invite rejected and no account is created", async () => {
    const admin = await createUser(db, { username: "ex_admin", role: "admin" });
    const { token } = await createSignupInvite(db, admin.id, {});
    await db.update(signupInvite).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(signupInvite.token, token));
    await expect(signUp(db, auth, { ...pw, username: "ex_new", inviteToken: token })).rejects.toMatchObject({
      code: "INVITE_INVALID",
    });
    expect(await db.select().from(user).where(eq(user.username, "ex_new"))).toHaveLength(0);
    await expect(signUp(db, auth, { ...pw, username: "ex_new2", inviteToken: "bogus" })).rejects.toMatchObject({
      code: "INVITE_INVALID",
    });
  });

  it("invite cannot be used twice, even concurrently", async () => {
    const admin = await createUser(db, { username: "tw_admin", role: "admin" });
    const { token } = await createSignupInvite(db, admin.id, {});
    await signUp(db, auth, { ...pw, username: "tw_one", inviteToken: token });
    await expect(signUp(db, auth, { ...pw, username: "tw_two", inviteToken: token })).rejects.toMatchObject({
      code: "INVITE_INVALID",
    });
    const { token: t2 } = await createSignupInvite(db, admin.id, {});
    const a = await createUser(db, { username: "tw_a", status: "pending" });
    const b = await createUser(db, { username: "tw_b", status: "pending" });
    const res = await Promise.allSettled([consumeSignupInvite(db, t2, a.id), consumeSignupInvite(db, t2, b.id)]);
    expect(res.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  });

  it("non-admin cannot create a project-less invite; personal projects rejected", async () => {
    const u = await createUser(db, { username: "np_user" });
    await expect(createSignupInvite(db, u.id, {})).rejects.toMatchObject({ code: "FORBIDDEN" });
    const p = await createProjectFor(db, u.id, "개인", true);
    await expect(createSignupInvite(db, u.id, { projectId: p.id })).rejects.toMatchObject({ code: "PERSONAL_PROJECT" });
  });

  it("only admins issue signup links: a project owner who is not an admin is refused (signup stays admin-approved)", async () => {
    const owner = await createUser(db, { username: "oa_owner" });
    const p = await createProjectFor(db, owner.id, "P");
    await expect(createSignupInvite(db, owner.id, { projectId: p.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("a link an owner issued before the rule changed is rejected and leaves no account", async () => {
    const owner = await createUser(db, { username: "ol_owner" });
    const p = await createProjectFor(db, owner.id, "P");
    await db.insert(signupInvite).values({ token: "old-owner-token", createdBy: owner.id, projectId: p.id, role: "editor", expiresAt: new Date(Date.now() + 86_400_000) });
    await expect(signUp(db, auth, { ...pw, username: "ol_new", inviteToken: "old-owner-token" })).rejects.toMatchObject({ code: "INVITE_INVALID" });
    expect(await db.select().from(user).where(eq(user.username, "ol_new"))).toHaveLength(0);
  });

  it("invite from an admin who was later demoted is rejected and leaves no account", async () => {
    const owner = await createUser(db, { username: "dm_owner", role: "admin" });
    const other = await createUser(db, { username: "dm_other" });
    const p = await createProjectFor(db, owner.id, "P");
    await inviteToProject(db, owner.id, p.id, "dm_other", "owner");
    const { token } = await createSignupInvite(db, owner.id, { projectId: p.id });
    await db.update(user).set({ role: "user" }).where(eq(user.id, owner.id));
    await expect(signUp(db, auth, { ...pw, username: "dm_new", inviteToken: token })).rejects.toMatchObject({
      code: "INVITE_INVALID",
    });
    expect(await db.select().from(user).where(eq(user.username, "dm_new"))).toHaveLength(0);
    expect(other.id).toBeTruthy();
  });

  it("project-less invite from an admin later banned is rejected", async () => {
    const admin = await createUser(db, { username: "bn_admin", role: "admin" });
    const { token } = await createSignupInvite(db, admin.id, {});
    await db.update(user).set({ banned: true }).where(eq(user.id, admin.id));
    await expect(signUp(db, auth, { ...pw, username: "bn_new", inviteToken: token })).rejects.toMatchObject({
      code: "INVITE_INVALID",
    });
    expect(await db.select().from(user).where(eq(user.username, "bn_new"))).toHaveLength(0);
    const a = await createUser(db, { username: "bn_pending", status: "pending" });
    await expect(consumeSignupInvite(db, token, a.id)).rejects.toMatchObject({ code: "INVITE_INVALID" });
  });
});
