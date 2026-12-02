import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { createTestDb } from "../helpers/testDb";
import type { DB } from "@/server/db/client";
import { createAuth, type Auth } from "@/server/auth/auth";
import { createActiveUser } from "@/server/services/accounts";
import { AI_KRW_PER_USD_KEY, getSetting } from "@/server/services/settings";
import { AI_KEYS } from "@/server/ai/service";
import { getAi } from "@/server/ai/runtime";
import { eq } from "drizzle-orm";
import { user } from "@/server/db/schema";
import { MEETING_AI_USER_ID } from "@/server/meetings/system-user";
import { GET as aiGET, PUT as aiPUT } from "@/app/api/admin/ai/route";
import { POST as recheckPOST } from "@/app/api/admin/ai/recheck/route";

let db: DB;
let auth: Auth;
let adminId: string;
let userId: string;
let adminCookie: string;
let userCookie: string;
const prevFake = process.env.AI_FAKE;

const signIn = (username: string) =>
  auth.api.signInUsername({ body: { username, password: "password-1234" }, asResponse: true });
const cookieOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const req = (cookie: string, method = "GET", body?: unknown) =>
  new Request("http://localhost:9194/api/admin/ai", {
    method,
    headers: { cookie, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

beforeAll(async () => {
  // AI_FAKE: getAi() must create neither a real client nor the recheck timer.
  process.env.AI_FAKE = "1";
  db = await createTestDb();
  auth = createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:9194" });
  adminId = (await createActiveUser(db, auth, { username: "ai_adm", password: "password-1234", nickname: "관리" }, { role: "admin" })).userId;
  userId = (await createActiveUser(db, auth, { username: "ai_plain", password: "password-1234", nickname: "일반" })).userId;
  globalThis.__mindmapRuntime = { events: new EventEmitter(), collab: null, db };
  globalThis.__mindmapAuth = auth;
  adminCookie = cookieOf(await signIn("ai_adm"));
  userCookie = cookieOf(await signIn("ai_plain"));
});

afterAll(() => {
  if (prevFake === undefined) delete process.env.AI_FAKE;
  else process.env.AI_FAKE = prevFake;
});

describe("admin AI routes", () => {
  it("AI_FAKE=1 creates only the fake client: no CLI, no timer", () => {
    const ai = getAi();
    expect(ai.fake).toBe(true);
    expect(ai.cli).toBeNull();
    expect(ai.recheckTimer).toBeNull();
    expect(ai.api).not.toBeNull();
  });

  it("non-admins get 403 on every admin AI route", async () => {
    expect((await aiGET(req(userCookie))).status).toBe(403);
    expect((await aiPUT(req(userCookie, "PUT", { cliFallbackUserId: userId }))).status).toBe(403);
    expect((await recheckPOST(req(userCookie, "POST"))).status).toBe(403);
    expect(await getSetting(db, AI_KEYS.cliUser, null)).toBeNull();
  });

  it("GET returns the snapshot", async () => {
    const res = await aiGET(req(adminCookie));
    expect(res.status).toBe(200);
    const b = await res.json();
    expect(b.budgetUsd).toBe(100);
    expect(b.exhausted).toBeNull();
    expect(b.models).toEqual({ expand: "claude-haiku-5-5", search: "claude-sonnet-5-5", summarize: "claude-haiku-5-5", organize: "claude-sonnet-5-5", reduce: "claude-sonnet-5-5", document: "claude-sonnet-5-5", meeting_interim: "claude-haiku-5-5", meeting_final: "claude-sonnet-5-5", meeting_terms: "claude-haiku-5-5", meeting_complete: "claude-sonnet-5-5" });
    expect(b.report.totalCostUsd).toBe(0);
    expect(b.report.webSearches).toBe(0);
    expect(b.searchModels).toEqual(["claude-sonnet-5-5", "claude-opus-5-5"]);
  });

  it("PUT never accepts the meeting-ai system user as the CLI master, even with an admin role", async () => {
    await db.update(user).set({ role: "admin" }).where(eq(user.id, MEETING_AI_USER_ID));
    try {
      expect((await aiPUT(req(adminCookie, "PUT", { cliFallbackUserId: MEETING_AI_USER_ID }))).status).toBe(400);
      expect(await getSetting(db, AI_KEYS.cliUser, null)).toBeNull();
    } finally {
      await db.update(user).set({ role: "user" }).where(eq(user.id, MEETING_AI_USER_ID));
    }
  });

  it("the snapshot tells the page whether meetings are on (M-2: meeting model rows hidden while dark)", async () => {
    const saved = { on: process.env.MEETINGS_ENABLED, fake: process.env.STT_FAKE };
    try {
      delete process.env.MEETINGS_ENABLED;
      delete process.env.STT_FAKE;
      expect((await (await aiGET(req(adminCookie))).json()).meetingsEnabled).toBe(false);
      process.env.MEETINGS_ENABLED = "1";
      expect((await (await aiGET(req(adminCookie))).json()).meetingsEnabled).toBe(true);
    } finally {
      if (saved.on === undefined) delete process.env.MEETINGS_ENABLED;
      else process.env.MEETINGS_ENABLED = saved.on;
      if (saved.fake === undefined) delete process.env.STT_FAKE;
      else process.env.STT_FAKE = saved.fake;
    }
  });

  it("the meeting AI features have their own model settings", async () => {
    const b = await (await aiGET(req(adminCookie))).json();
    expect(b.models.meeting_interim).toBe("claude-haiku-5-5");
    expect(b.models.meeting_final).toBe("claude-sonnet-5-5");
  });

  it("PUT only accepts an administrator as the CLI master and allowlisted models", async () => {
    expect((await aiPUT(req(adminCookie, "PUT", { cliFallbackUserId: userId }))).status).toBe(400);
    expect(await getSetting(db, AI_KEYS.cliUser, null)).toBeNull();
    expect((await aiPUT(req(adminCookie, "PUT", { models: { expand: "claude-x" } }))).status).toBe(400);
    expect((await aiPUT(req(adminCookie, "PUT", { models: { nope: "claude-haiku-5-5" } }))).status).toBe(400);
    // Web search (web_search_20250305) runs only on SEARCH_MODELS (Haiku is excluded on purpose).
    expect((await aiPUT(req(adminCookie, "PUT", { models: { search: "claude-haiku-5-5" } }))).status).toBe(400);

    const ok = await aiPUT(req(adminCookie, "PUT", { cliFallbackUserId: adminId, budgetUsd: 50, models: { summarize: "claude-sonnet-5-5" } }));
    expect(ok.status).toBe(200);
    const b = await ok.json();
    expect(b.cliFallbackUserId).toBe(adminId);
    expect(b.budgetUsd).toBe(50);
    expect(b.models.summarize).toBe("claude-sonnet-5-5");

    await aiPUT(req(adminCookie, "PUT", { cliFallbackUserId: null }));
    expect(await getSetting(db, AI_KEYS.cliUser, null)).toBeNull();
  });

  it("KRW rate: default 1400, integer 500–5000, checked with the budget before either is saved", async () => {
    expect((await (await aiGET(req(adminCookie))).json()).krwPerUsd).toBe(1400);
    for (const bad of [499, 5001, 1400.5, "1400", null]) {
      expect((await aiPUT(req(adminCookie, "PUT", { krwPerUsd: bad }))).status).toBe(400);
    }
    expect((await aiPUT(req(userCookie, "PUT", { krwPerUsd: 1300 }))).status).toBe(403);
    // a bad rate leaves the budget sent with it unsaved
    const before = (await (await aiGET(req(adminCookie))).json()).budgetUsd;
    expect((await aiPUT(req(adminCookie, "PUT", { budgetUsd: 77, krwPerUsd: 10 }))).status).toBe(400);
    expect((await (await aiGET(req(adminCookie))).json()).budgetUsd).toBe(before);

    const ok = await aiPUT(req(adminCookie, "PUT", { budgetUsd: 60, krwPerUsd: 1350 }));
    expect(ok.status).toBe(200);
    const b = await ok.json();
    expect([b.budgetUsd, b.krwPerUsd]).toEqual([60, 1350]);
    expect(await getSetting(db, AI_KRW_PER_USD_KEY, null)).toBe(1350);
  });

  it("recheck is a no-op when not exhausted", async () => {
    const res = await recheckPOST(req(adminCookie, "POST"));
    expect(await res.json()).toEqual({ exhausted: false });
  });
});
