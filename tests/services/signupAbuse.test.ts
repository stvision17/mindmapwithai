import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "../helpers/testDb";
import { createUser } from "../helpers/fixtures";
import type { DB } from "@/server/db/client";
import { createAuth, type Auth } from "@/server/auth/auth";
import { signUp } from "@/server/services/accounts";
import { createSignupInvite } from "@/server/services/invites";
import { createSignupLimiter, enforceSignupRate } from "@/server/signupGuard";
import { errorResponse } from "@/server/api";
import { AppError } from "@/server/errors";

let db: DB;
let auth: Auth;

beforeAll(async () => {
  db = await createTestDb();
  auth = createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:9194" });
});

const base = { password: "password-1234", nickname: "닉네임" };

describe("signup rate limiter", () => {
  const savedEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it("allows max hits per IP per window, then refuses until the window passes", () => {
    const l = createSignupLimiter({ max: 2, windowMs: 1_000 });
    expect(l.hit("203.0.113.1", 0)).toBe(true);
    expect(l.hit("203.0.113.1", 10)).toBe(true);
    expect(l.hit("203.0.113.1", 20)).toBe(false);
    expect(l.hit("203.0.113.2", 20)).toBe(true); // other client unaffected
    expect(l.hit("203.0.113.1", 1_001)).toBe(true); // first hit expired
  });

  it("enforceSignupRate throws RATE_LIMITED (429, Korean message) past the limit", () => {
    delete process.env.AUTH_RATE_LIMIT;
    const l = createSignupLimiter({ max: 1, windowMs: 60_000 });
    const h = new Headers({ "x-mindmap-client-ip": "198.51.100.7" });
    enforceSignupRate(h, l);
    let err: unknown;
    try {
      enforceSignupRate(h, l);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe("RATE_LIMITED");
    expect((err as AppError).message).toMatch(/잠시 후/);
    expect(errorResponse(err).status).toBe(429);
  });

  it("is disabled with AUTH_RATE_LIMIT=off (e2e)", () => {
    process.env.AUTH_RATE_LIMIT = "off";
    const l = createSignupLimiter({ max: 1, windowMs: 60_000 });
    const h = new Headers({ "x-mindmap-client-ip": "198.51.100.8" });
    for (let i = 0; i < 5; i++) enforceSignupRate(h, l);
  });

  it("reads SIGNUP_RATE_LIMIT_MAX / SIGNUP_RATE_LIMIT_WINDOW_MIN", () => {
    process.env.SIGNUP_RATE_LIMIT_MAX = "3";
    process.env.SIGNUP_RATE_LIMIT_WINDOW_MIN = "10";
    const l = createSignupLimiter();
    expect(l.max).toBe(3);
    expect(l.windowMs).toBe(600_000);
  });
});

describe("signup validation matches profile rules", () => {
  it("rejects malformed or oversized contact email and phone", async () => {
    await expect(signUp(db, auth, { ...base, username: "v_mail1", contactEmail: "not-an-email" })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      signUp(db, auth, { ...base, username: "v_mail2", contactEmail: `${"a".repeat(249)}@b.com` }), // 255 > 254
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(signUp(db, auth, { ...base, username: "v_phone", phone: "1".repeat(41) })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(signUp(db, auth, { ...base, username: "v_nick", nickname: "n".repeat(41) })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(signUp(db, auth, { ...base, username: "v_pw", password: "p".repeat(129) })).rejects.toMatchObject({ code: "VALIDATION" });
    const ok = await signUp(db, auth, { ...base, username: "v_ok", contactEmail: " a@b.co ", phone: "010-1234-5678" });
    expect(ok.status).toBe("pending");
  });
});

describe("pending account cap", () => {
  it("refuses new non-invite signups once pending accounts reach the cap; invites still work", async () => {
    const capDb = await createTestDb();
    const capAuth = createAuth(capDb, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:9194" });
    await signUp(capDb, capAuth, { ...base, username: "cap_a" }, { maxPending: 2 });
    await signUp(capDb, capAuth, { ...base, username: "cap_b" }, { maxPending: 2 });
    await expect(signUp(capDb, capAuth, { ...base, username: "cap_c" }, { maxPending: 2 })).rejects.toMatchObject({
      code: "SIGNUP_CLOSED",
    });
    const owner = await createUser(capDb, { username: "cap_owner", role: "admin" });
    const { token } = await createSignupInvite(capDb, owner.id, {});
    const r = await signUp(capDb, capAuth, { ...base, username: "cap_inv", inviteToken: token }, { maxPending: 2 });
    expect(r.status).toBe("active");
  });
});
