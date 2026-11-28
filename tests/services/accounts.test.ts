import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb } from "../helpers/testDb";
import type { DB } from "@/server/db/client";
import { user } from "@/server/db/schema";
import { createAuth, type Auth } from "@/server/auth/auth";
import { getSessionUserWith } from "@/server/auth/session";
import {
  approveUser,
  changeOwnPassword,
  createActiveUser,
  listUsers,
  resetPassword,
  setBanned,
  signUp,
} from "@/server/services/accounts";
import { MEETING_AI_USER_ID } from "@/server/meetings/system-user";

let db: DB;
let auth: Auth;

beforeAll(async () => {
  db = await createTestDb();
  auth = createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:9194" });
});

const base = { password: "password-1234", nickname: "닉네임" };

async function signIn(username: string, password: string) {
  return auth.api.signInUsername({ body: { username, password }, asResponse: true });
}

describe("accounts", () => {
  it("a user created through the real signup path gets the white theme", async () => {
    const r = await signUp(db, auth, { ...base, username: "theme_signup" });
    const [row] = await db.select().from(user).where(eq(user.id, r.userId));
    expect(row.theme).toBe("white");
  });

  it("signup without invite is pending", async () => {
    const r = await signUp(db, auth, { ...base, username: "pend_user" });
    expect(r.status).toBe("pending");
    const [row] = await db.select().from(user).where(eq(user.id, r.userId));
    expect(row.status).toBe("pending");
    expect(row.email).toBe("pend_user@users.mindmap.local");
    const res = await signIn("pend_user", base.password);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await res.json()).code).toBe("ACCOUNT_PENDING");
  });

  it("duplicate username rejected", async () => {
    await signUp(db, auth, { ...base, username: "dup_user" });
    await expect(signUp(db, auth, { ...base, username: "dup_user" })).rejects.toMatchObject({
      code: "USERNAME_TAKEN",
    });
  });

  it("invalid username rejected", async () => {
    for (const username of ["Ab", "한글", "abc!", "a".repeat(21)]) {
      await expect(signUp(db, auth, { ...base, username })).rejects.toMatchObject({ code: "VALIDATION" });
    }
    await expect(signUp(db, auth, { ...base, username: "short_pw", password: "1234567" })).rejects.toMatchObject({
      code: "VALIDATION",
    });
  });

  it("active user can sign in with username", async () => {
    const r = await signUp(db, auth, { ...base, username: "ok_user" });
    await db.update(user).set({ status: "active" }).where(eq(user.id, r.userId));
    const res = await signIn("ok_user", base.password);
    expect(res.status).toBe(200);
    const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const su = await getSessionUserWith(auth, new Headers({ cookie }));
    expect(su).toMatchObject({ username: "ok_user", nickname: "닉네임", role: "user", mustChangePassword: false });
  });

  it("banned user cannot sign in", async () => {
    const r = await createActiveUser(db, auth, { ...base, username: "banned_user" });
    await db.update(user).set({ banned: true }).where(eq(user.id, r.userId));
    const res = await signIn("banned_user", base.password);
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it("changeOwnPassword clears mustChangePassword", async () => {
    const r = await createActiveUser(db, auth, { ...base, username: "chg_user" }, { mustChangePassword: true });
    await expect(changeOwnPassword(db, auth, r.userId, "wrong-password", "new-password-1")).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(changeOwnPassword(db, auth, r.userId, base.password, "short")).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await changeOwnPassword(db, auth, r.userId, base.password, "new-password-1");
    const [row] = await db.select().from(user).where(eq(user.id, r.userId));
    expect(row.mustChangePassword).toBe(false);
    expect((await signIn("chg_user", base.password)).status).toBeGreaterThanOrEqual(400);
    expect((await signIn("chg_user", "new-password-1")).status).toBe(200);
  });

  it("changeOwnPassword caps length at 128 and revokes the user's other sessions", async () => {
    const r = await createActiveUser(db, auth, { ...base, username: "chg_sess" });
    await expect(changeOwnPassword(db, auth, r.userId, base.password, "x".repeat(129))).rejects.toMatchObject({
      code: "VALIDATION",
    });
    const cookieOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const mine = new Headers({ cookie: cookieOf(await signIn("chg_sess", base.password)) });
    const other = new Headers({ cookie: cookieOf(await signIn("chg_sess", base.password)) });
    const current = await auth.api.getSession({ headers: mine });
    await changeOwnPassword(db, auth, r.userId, base.password, "y".repeat(128), current!.session.id);
    expect(await getSessionUserWith(auth, mine)).not.toBeNull();
    expect(await getSessionUserWith(auth, other)).toBeNull();
  });

  it("migration 0006 seeds the meeting-ai system user", async () => {
    const [row] = await db.select().from(user).where(eq(user.id, MEETING_AI_USER_ID));
    expect(row).toMatchObject({
      name: "회의 AI",
      email: "meeting-ai@system.invalid",
      username: "meeting-ai",
      displayUsername: "회의 AI",
      role: "user",
      banned: true,
      banReason: "system",
      status: "active",
      mustChangePassword: false,
      theme: "white",
    });
  });

  it("meeting-ai cannot sign in and is hidden from listUsers, searchUsers and invite-by-username", async () => {
    // no credential account and banned: every password fails
    for (const password of ["password-1234", "", "meeting-ai"]) {
      const res = await signIn("meeting-ai", password);
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
    await expect(signUp(db, auth, { ...base, username: "meeting-ai" })).rejects.toMatchObject({ code: "USERNAME_TAKEN" });
    expect((await listUsers(db)).map((u) => u.id)).not.toContain(MEETING_AI_USER_ID);
    expect((await listUsers(db, { status: "active" })).map((u) => u.id)).not.toContain(MEETING_AI_USER_ID);
    expect((await listUsers(db, { query: "meeting" })).map((u) => u.id)).not.toContain(MEETING_AI_USER_ID);
    expect((await listUsers(db, { query: "회의" })).map((u) => u.id)).not.toContain(MEETING_AI_USER_ID);
    // searchUsers and invite-by-username: tests/services/invites.test.ts
  });

  it("setBanned, resetPassword and approveUser reject meeting-ai", async () => {
    const admin = await createActiveUser(db, auth, { ...base, username: "mai_admin" }, { role: "admin" });
    await expect(setBanned(db, auth, admin.userId, MEETING_AI_USER_ID, false)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(setBanned(db, auth, admin.userId, MEETING_AI_USER_ID, true)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(resetPassword(db, auth, admin.userId, MEETING_AI_USER_ID)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(approveUser(db, admin.userId, MEETING_AI_USER_ID)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const [row] = await db.select().from(user).where(eq(user.id, MEETING_AI_USER_ID));
    expect(row.banned).toBe(true);
    expect(row.mustChangePassword).toBe(false);
  });
});
