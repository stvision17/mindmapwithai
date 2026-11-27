import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb } from "../helpers/testDb";
import type { DB } from "@/server/db/client";
import { project, session, user } from "@/server/db/schema";
import { createAuth, type Auth } from "@/server/auth/auth";
import { getSessionUserWith } from "@/server/auth/session";
import {
  approveUser,
  createActiveUser,
  generateTempPassword,
  listUsers,
  resetPassword,
  setBanned,
  signUp,
} from "@/server/services/accounts";
import { getAiMonthlyLimit, setSetting } from "@/server/services/settings";
import { createProjectFor, createUser } from "../helpers/fixtures";
import { listAllProjects } from "@/server/services/projects";
import { EventEmitter } from "node:events";
import { GET as usersGET } from "@/app/api/admin/users/route";
import { GET as settingsGET } from "@/app/api/admin/settings/route";
import { onUserBanned } from "@/server/events";

let db: DB;
let auth: Auth;
let adminId: string;
let adminCookie: string;
let userCookie: string;

beforeAll(async () => {
  db = await createTestDb();
  auth = createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:9194" });
  adminId = (await createActiveUser(db, auth, { username: "adm", password: "password-1234", nickname: "관리" }, { role: "admin" })).userId;
  await createActiveUser(db, auth, { username: "plain", password: "password-1234", nickname: "일반" });
  // Route handlers resolve the DB/auth through the process-wide runtime.
  globalThis.__mindmapRuntime = { events: new EventEmitter(), collab: null, db };
  globalThis.__mindmapAuth = auth;
  adminCookie = cookieOf(await signIn("adm", "password-1234"));
  userCookie = cookieOf(await signIn("plain", "password-1234"));
});

const base = { password: "password-1234", nickname: "닉" };
const signIn = (username: string, password: string) =>
  auth.api.signInUsername({ body: { username, password }, asResponse: true });
const cookieOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

describe("admin", () => {
  it("approveUser activates pending user", async () => {
    const r = await signUp(db, auth, { ...base, username: "to_approve" });
    expect((await listUsers(db, { status: "pending" })).map((u) => u.username)).toContain("to_approve");
    expect((await listUsers(db, { query: "to_appr" })).length).toBe(1);
    await approveUser(db, adminId, r.userId);
    const [row] = await db.select().from(user).where(eq(user.id, r.userId));
    expect(row.status).toBe("active");
    expect((await signIn("to_approve", base.password)).status).toBe(200);
  });

  it("listUsers search treats _ and % literally", async () => {
    await createUser(db, { username: "likeaxb" });
    await createUser(db, { username: "like_b" });
    const names = (await listUsers(db, { query: "like_" })).map((u) => u.username);
    expect(names).toContain("like_b");
    expect(names).not.toContain("likeaxb");
    expect(await listUsers(db, { query: "%" })).toHaveLength(0);
  });

  it("resetPassword returns temp password that works and forces change", async () => {
    const r = await createActiveUser(db, auth, { ...base, username: "rp_user" });
    const { tempPassword } = await resetPassword(db, auth, adminId, r.userId);
    expect(tempPassword).toMatch(/^[A-HJ-NP-Za-km-z2-9]{12}$/);
    expect((await signIn("rp_user", base.password)).status).toBeGreaterThanOrEqual(400);
    const res = await signIn("rp_user", tempPassword);
    expect(res.status).toBe(200);
    const su = await getSessionUserWith(auth, new Headers({ cookie: cookieOf(res) }));
    expect(su?.mustChangePassword).toBe(true);
  });

  it("resetPassword revokes existing sessions", async () => {
    const r = await createActiveUser(db, auth, { ...base, username: "rv_user" });
    const res = await signIn("rv_user", base.password);
    const headers = new Headers({ cookie: cookieOf(res) });
    expect(await getSessionUserWith(auth, headers)).not.toBeNull();
    await resetPassword(db, auth, adminId, r.userId);
    expect(await db.select().from(session).where(eq(session.userId, r.userId))).toHaveLength(0);
    expect(await getSessionUserWith(auth, headers)).toBeNull();
  });

  it("setBanned blocks sign-in and emits event", async () => {
    const r = await createActiveUser(db, auth, { ...base, username: "ban_user" });
    const seen: string[] = [];
    const off = onUserBanned((id) => seen.push(id));
    const res0 = await signIn("ban_user", base.password);
    await setBanned(db, auth, adminId, r.userId, true, "스팸");
    off();
    expect(seen).toEqual([r.userId]);
    expect(await getSessionUserWith(auth, new Headers({ cookie: cookieOf(res0) }))).toBeNull();
    const res = await signIn("ban_user", base.password);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await res.json()).code).toMatch(/^(ACCOUNT_BANNED|BANNED_USER)$/); // admin plugin reports BANNED_USER first
    await setBanned(db, auth, adminId, r.userId, false);
    expect((await signIn("ban_user", base.password)).status).toBe(200);
  });

  it("non-admin cannot call admin api", async () => {
    const mk = (cookie?: string) => new Request("http://localhost:9194/api/admin/users", { headers: cookie ? { cookie } : {} });
    expect((await usersGET(mk(userCookie))).status).toBe(403);
    expect((await settingsGET(mk(userCookie))).status).toBe(403);
    expect((await usersGET(mk())).status).toBe(401);
    const ok = await usersGET(mk(adminCookie));
    expect(ok.status).toBe(200);
    expect((await ok.json()).users.length).toBeGreaterThan(0);
  });

  it("temp password avoids ambiguous characters", () => {
    for (let i = 0; i < 200; i++) expect(generateTempPassword()).not.toMatch(/[0Ol1I]/);
  });

  it("ai.monthlyLimit defaults to 300", async () => {
    expect(await getAiMonthlyLimit(db)).toBe(300);
    await setSetting(db, "ai.monthlyLimit", 50);
    expect(await getAiMonthlyLimit(db)).toBe(50);
  });

  it("listAllProjects lists projects of multiple users incl. personal and deleted", async () => {
    const a = await createUser(db, { username: "pl_a" });
    const b = await createUser(db, { username: "pl_b" });
    await createProjectFor(db, a.id, "A 개인", true);
    await createProjectFor(db, b.id, "B 공유");
    const del = await createProjectFor(db, b.id, "B 삭제");
    await db.update(project).set({ deletedAt: new Date() }).where(eq(project.id, del.id));
    const rows = await listAllProjects(db);
    const by = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(by["A 개인"]).toMatchObject({ isPersonal: true, ownerName: "pl_a" });
    expect(by["B 공유"]).toMatchObject({ isPersonal: false, ownerName: "pl_b" });
    expect(by["B 삭제"].deletedAt).not.toBeNull();
  });
});
