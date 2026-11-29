import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb } from "../helpers/testDb";
import type { DB } from "@/server/db/client";
import { user } from "@/server/db/schema";
import { createAuth, type Auth } from "@/server/auth/auth";
import { createActiveUser } from "@/server/services/accounts";

const APP = "http://localhost:9194";
let db: DB;
let auth: Auth;
let ipSeq = 0;
/** Better Auth's memory rate-limit store is module-global: give every request group its own client IP. */
const freshIp = () => `198.18.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`;

beforeAll(async () => {
  db = await createTestDb();
  auth = createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: APP });
  await createActiveUser(db, auth, { username: "surf_user", nickname: "s", password: "password-1234" });
  await createActiveUser(db, auth, { username: "surf_admin", nickname: "a", password: "password-1234" }, { role: "admin" });
});

function call(path: string, o: { method?: string; body?: unknown; cookie?: string; ip?: string } = {}) {
  const headers: Record<string, string> = { origin: APP, "x-mindmap-client-ip": o.ip ?? freshIp() };
  if (o.body !== undefined) headers["content-type"] = "application/json";
  if (o.cookie) headers.cookie = o.cookie;
  return auth.handler(
    new Request(`${APP}/api/auth${path}`, {
      method: o.method ?? "POST",
      headers,
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    }),
  );
}

async function login(username: string) {
  const res = await call("/sign-in/username", { body: { username, password: "password-1234" } });
  expect(res.status).toBe(200);
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

describe("Better Auth HTTP surface", () => {
  it("blocks profile/credential endpoints the app replaces with its own routes", async () => {
    const cookie = await login("surf_user");
    const cases: [string, unknown][] = [
      ["/update-user", { name: "hacked" }],
      ["/change-password", { currentPassword: "password-1234", newPassword: "another-pass-1" }],
      ["/change-email", { newEmail: "x@example.com" }],
      ["/delete-user", {}],
      ["/is-username-available", { username: "surf_admin" }],
    ];
    for (const [path, body] of cases) {
      const res = await call(path, { body, cookie });
      expect(res.status, path).toBe(403);
    }
    const [row] = await db.select({ name: user.name }).from(user).where(eq(user.username, "surf_user"));
    expect(row.name).toBe("s");
  });

  it("blocks the admin plugin's HTTP endpoints even for admins", async () => {
    const cookie = await login("surf_admin");
    expect((await call("/admin/list-users", { method: "GET", cookie })).status).toBe(403);
    expect((await call("/admin/set-role", { body: { userId: "x", role: "admin" }, cookie })).status).toBe(403);
  });

  it("the admin endpoints that could reach meeting-ai are refused over HTTP", async () => {
    const cookie = await login("surf_admin");
    const userId = "meeting-ai";
    const cases: [string, string, unknown][] = [
      ["/admin/list-users", "GET", undefined],
      ["/admin/unban-user", "POST", { userId }],
      ["/admin/impersonate-user", "POST", { userId }],
      ["/admin/set-user-password", "POST", { userId, newPassword: "password-1234" }],
      ["/admin/remove-user", "POST", { userId }],
    ];
    for (const [path, method, body] of cases) {
      expect((await call(path, { method, body, cookie })).status, path).toBe(403);
    }
    const [row] = await db.select({ banned: user.banned }).from(user).where(eq(user.id, userId));
    expect(row.banned).toBe(true);
  });

  it("still allows sign-in, get-session and sign-out", async () => {
    const cookie = await login("surf_user");
    const s = await call("/get-session", { method: "GET", cookie });
    expect(s.status).toBe(200);
    expect((await s.json())?.user?.username).toBe("surf_user");
    expect((await call("/sign-out", { body: {}, cookie })).status).toBe(200);
  });

  it("limits sign-in attempts per client IP (10 per 15 minutes)", async () => {
    const ip = freshIp();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await call("/sign-in/username", { body: { username: "surf_user", password: "wrong-password" }, ip });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
    // another client is not affected
    expect((await call("/sign-in/username", { body: { username: "surf_user", password: "password-1234" } })).status).toBe(200);
    // email sign-in has the same rule
    const ip2 = freshIp();
    for (let i = 0; i < 10; i++) await call("/sign-in/email", { body: { email: "nobody@x.y", password: "wrong-password" }, ip: ip2 });
    expect((await call("/sign-in/email", { body: { email: "nobody@x.y", password: "wrong-password" }, ip: ip2 })).status).toBe(429);
  });
});
