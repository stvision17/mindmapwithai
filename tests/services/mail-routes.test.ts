import { EventEmitter } from "node:events";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb } from "../helpers/testDb";
import type { DB } from "@/server/db/client";
import { mailOutbox, user } from "@/server/db/schema";
import { createAuth, type Auth } from "@/server/auth/auth";
import { createActiveUser } from "@/server/services/accounts";
import { GET as prefsGET, PUT as prefsPUT } from "@/app/api/account/mail-prefs/route";
import { POST as testPOST } from "@/app/api/account/test-mail/route";
import { resetTestMailLimiter, sendTestMail, TEST_MAIL_WINDOW_MS } from "@/server/mail/testMail";

let db: DB;
let auth: Auth;
let me: string;
let cookie = "";
const ENV_KEYS = ["MAIL_FAKE", "SMTP_HOST", "MAIL_FROM", "APP_URL"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const URL_BASE = "http://localhost:9194";

beforeAll(async () => {
  db = await createTestDb();
  auth = createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: URL_BASE });
  me = (await createActiveUser(db, auth, { username: "mail_me", password: "password-1234", nickname: "나", contactEmail: "me@example.com" })).userId;
  globalThis.__mindmapRuntime = { events: new EventEmitter(), collab: null, db } as never;
  globalThis.__mindmapAuth = auth;
  const res = await auth.api.signInUsername({ body: { username: "mail_me", password: "password-1234" }, asResponse: true });
  cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
});
beforeEach(() => {
  process.env.MAIL_FAKE = "1";
  process.env.APP_URL = "https://mind.example.com";
  delete process.env.SMTP_HOST;
  delete process.env.MAIL_FROM;
  resetTestMailLimiter();
});
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const get = () => prefsGET(new Request(`${URL_BASE}/api/account/mail-prefs`, { headers: { cookie } }));
const put = (body: unknown) =>
  prefsPUT(
    new Request(`${URL_BASE}/api/account/mail-prefs`, {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
const testMail = (c = cookie) => testPOST(new Request(`${URL_BASE}/api/account/test-mail`, { method: "POST", headers: { cookie: c } }));

describe("mail prefs route", () => {
  it("requires a session", async () => {
    expect((await prefsGET(new Request(`${URL_BASE}/api/account/mail-prefs`))).status).toBe(401);
    expect((await testMail("")).status).toBe(401);
  });

  it("GET: enabled flag and defaults; PUT persists a toggle and keeps the rest", async () => {
    let b = await (await get()).json();
    expect(b).toEqual({ enabled: true, prefs: { invite: true, digest: true, meeting_report: true, signup: true } });
    const r = await put({ digest: false });
    expect(r.status).toBe(200);
    b = await (await get()).json();
    expect(b.prefs).toEqual({ invite: true, digest: false, meeting_report: true, signup: true });
    await put({ digest: true, invite: false });
    expect((await (await get()).json()).prefs).toEqual({ invite: false, digest: true, meeting_report: true, signup: true });
  });

  it("PUT rejects non-boolean values; mail off reports enabled: false", async () => {
    expect((await put({ invite: "no" })).status).toBe(400);
    delete process.env.MAIL_FAKE;
    expect(await (await get()).json()).toEqual({ enabled: false, prefs: null });
  });
});

describe("test mail", () => {
  it("sends at once (not via the outbox) to my address, then once per 10 minutes", async () => {
    const r = await testMail();
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, to: "me@example.com" });
    expect(await db.select().from(mailOutbox)).toHaveLength(0);
    const again = await testMail();
    expect(again.status).toBe(429);
    expect((await again.json()).message).toMatch(/^보내지 못했어요: /);
  });

  it("the limit window is 10 minutes", async () => {
    let t = 0;
    resetTestMailLimiter(() => t);
    const sent: unknown[] = [];
    const tr = { async sendMail(m: unknown) { sent.push(m); } };
    await sendTestMail(db, me, tr);
    t = TEST_MAIL_WINDOW_MS - 1;
    await expect(sendTestMail(db, me, tr)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    t = TEST_MAIL_WINDOW_MS + 1;
    await sendTestMail(db, me, tr);
    expect(sent).toHaveLength(2);
  });

  it("a send failure shows a short reason, never the server text", async () => {
    const tr = { async sendMail() { throw Object.assign(new Error("535 5.7.8 secret internals at smtp.corp"), { code: "EAUTH" }); } };
    const e = await sendTestMail(db, me, tr).catch((x) => x);
    expect(e.code).toBe("MAIL_FAILED");
    expect(e.message).toBe("보내지 못했어요: 메일 서버 로그인 실패");
    expect(e.message).not.toContain("internals");
  });

  it("mail off or no address → refused with a reason", async () => {
    delete process.env.MAIL_FAKE;
    const off = await testMail();
    expect(off.status).toBe(409);
    expect((await off.json()).message).toBe("보내지 못했어요: 메일 기능이 꺼져 있어요");
    process.env.MAIL_FAKE = "1";
    await db.update(user).set({ contactEmail: null }).where(eq(user.id, me));
    const none = await testMail();
    expect(none.status).toBe(400);
    expect((await none.json()).message).toMatch(/^보내지 못했어요: 연락용 이메일/);
    await db.update(user).set({ contactEmail: "me@example.com" }).where(eq(user.id, me));
  });
});
