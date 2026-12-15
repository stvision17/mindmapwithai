import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { eq, sql } from "drizzle-orm";
import { createTestDb } from "../helpers/testDb";
import { createMapRow, createProjectFor, createUser, grantFeatures } from "../helpers/fixtures";
import { meetingFixture, meetingSession } from "../helpers/meetings";
import type { DB } from "@/server/db/client";
import { aiUsage, map, meeting, user } from "@/server/db/schema";
import { createAuth, type Auth } from "@/server/auth/auth";
import { fromOutline } from "@/lib/mindmap/outline";
import { getTree } from "@/lib/mindmap/doc";
import { getSetting, setSetting } from "@/server/services/settings";
import type { AiClient, AiRequest, AiSearchRequest, AiSearchResult } from "@/server/ai/client";
import { AI_KEYS, runAi, runAiCall } from "@/server/ai/service";
import {
  FEATURE_OFF_MESSAGES,
  MASTER_USER_IDS_KEY,
  bundleFor,
  getFeatures,
  getMasterUserIds,
  isMaster,
  requireFeature,
} from "@/server/authz/features";
import { createActiveUser, listUsers, resetPassword, setBanned, setFeatures } from "@/server/services/accounts";
import { createMeeting, requestTranscription } from "@/server/meetings/service";
import { listUploadParts } from "@/server/meetings/upload";
import { MEETING_AI_USER_ID } from "@/server/meetings/system-user";
import { errorResponse } from "@/server/api";
import { AppError } from "@/server/errors";
import { PUT as featuresPUT } from "@/app/api/admin/users/[id]/features/route";
import { GET as myFeaturesGET } from "@/app/api/account/features/route";

let db: DB;
let auth: Auth;
const saved = { runtime: globalThis.__mindmapRuntime, auth: globalThis.__mindmapAuth };

beforeAll(async () => {
  db = await createTestDb();
  auth = createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:9194" });
  globalThis.__mindmapRuntime = { events: new EventEmitter(), collab: null, db } as never;
  globalThis.__mindmapAuth = auth;
});
afterAll(() => {
  globalThis.__mindmapRuntime = saved.runtime;
  globalThis.__mindmapAuth = saved.auth;
});
beforeEach(async () => {
  await setSetting(db, MASTER_USER_IDS_KEY, null);
  await setSetting(db, AI_KEYS.exhausted, null);
  await setSetting(db, "ai.monthlyLimit", 300);
});

const tag = () => Math.random().toString(36).slice(2, 8);
const OFF = { ai: false, search: false, meeting: false, storage: false };
const usageCount = async (userId: string) => (await db.select().from(aiUsage).where(eq(aiUsage.userId, userId)))[0]?.count ?? 0;

/** An AiClient that answers expand / search requests and counts every call. */
function countingAi() {
  const calls: string[] = [];
  const client: AiClient = {
    async generate<T>(req: AiRequest<T>): Promise<T> {
      calls.push(`generate:${req.feature}`);
      req.onUsage?.({ model: req.model, inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 });
      return req.schema.parse({ ideas: ["하나", "둘"] });
    },
    async search<T>(req: AiSearchRequest<T>): Promise<AiSearchResult<T>> {
      calls.push(`search:${req.feature}`);
      req.onUsage?.({ model: req.model, inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, webSearches: 1 });
      return { output: req.schema.parse({ ideas: [{ text: "소식", url: null }] }), resultUrls: [], searches: 1 };
    },
  };
  return { client, calls };
}

async function mapFor(features: Partial<typeof OFF>) {
  const owner = await createUser(db, { username: `fp_${tag()}`, features });
  const p = await createProjectFor(db, owner.id, "P");
  const m = await createMapRow(db, p.id, owner.id, "맵");
  const doc = new Y.Doc();
  fromOutline(doc, ["- 계획", "  - 준비물", "  - 2026년 AI 뉴스 검색"].join("\n"));
  await db.update(map).set({ ydoc: Buffer.from(Y.encodeStateAsUpdate(doc)) }).where(eq(map.id, m.id));
  const [plain, search] = getTree(doc).children;
  return { owner, mapId: m.id, plainId: plain.id, searchId: search.id };
}

describe("features helper", () => {
  it("no master setting: nobody is master; the columns decide", async () => {
    const u = await createUser(db, { username: `fh_${tag()}`, features: { ai: true, search: false, meeting: true } });
    expect(await getMasterUserIds(db)).toEqual([]);
    expect(await isMaster(db, u.id)).toBe(false);
    expect(await getFeatures(db, u.id)).toEqual({ ai: true, search: false, meeting: true, storage: true, isMaster: false });
    await expect(requireFeature(db, u.id, "search")).rejects.toMatchObject({ code: "FEATURE_OFF", message: FEATURE_OFF_MESSAGES.search });
    await expect(requireFeature(db, u.id, "ai")).resolves.toBeUndefined();
  });

  it("masters have every bundle whatever their columns hold; a malformed setting reads as none", async () => {
    const a = await createUser(db, { username: `fm_${tag()}`, features: OFF });
    const b = await createUser(db, { username: `fm_${tag()}`, features: OFF });
    await setSetting(db, MASTER_USER_IDS_KEY, [a.id, b.id]);
    for (const id of [a.id, b.id]) expect(await getFeatures(db, id)).toEqual({ ai: true, search: true, meeting: true, storage: true, isMaster: true });
    await setSetting(db, MASTER_USER_IDS_KEY, "not-a-list");
    expect(await getMasterUserIds(db)).toEqual([]);
    expect((await getFeatures(db, a.id)).ai).toBe(false);
    await setSetting(db, MASTER_USER_IDS_KEY, [a.id, 7, null]);
    expect(await getMasterUserIds(db)).toEqual([a.id]);
  });

  it("a real account starts with every bundle off", async () => {
    const { userId } = await createActiveUser(db, auth, { username: `real_${tag()}`, password: "password-1234", nickname: "새사람" });
    expect(await getFeatures(db, userId)).toEqual({ ai: false, search: false, meeting: false, storage: false, isMaster: false });
  });

  it("bundleFor maps every AI feature", () => {
    for (const f of ["expand", "organize", "reduce", "summarize", "document"] as const) expect(bundleFor(f)).toBe("ai");
    expect(bundleFor("search")).toBe("search");
    for (const f of ["meeting_interim", "meeting_final", "meeting_terms", "meeting_complete"] as const) expect(bundleFor(f)).toBe("meeting");
  });

  it("FEATURE_OFF answers 403", async () => {
    const res = errorResponse(new AppError("FEATURE_OFF", FEATURE_OFF_MESSAGES.ai));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: "FEATURE_OFF", message: FEATURE_OFF_MESSAGES.ai });
  });
});

describe("AI gate", () => {
  it("runAiCall refuses a billed user without the bundle before the quota or a model", async () => {
    const u = await createUser(db, { username: `ag_${tag()}`, features: OFF });
    const ai = countingAi();
    await expect(runAiCall({ db, api: ai.client, cli: null }, u.id, "summarize", async () => "x")).rejects.toMatchObject({
      code: "FEATURE_OFF", message: FEATURE_OFF_MESSAGES.ai,
    });
    await expect(runAiCall({ db, api: ai.client, cli: null }, u.id, "meeting_final", async () => "x")).rejects.toMatchObject({
      code: "FEATURE_OFF", message: FEATURE_OFF_MESSAGES.meeting,
    });
    expect(await usageCount(u.id)).toBe(0);
  });

  it("refuses before the exhausted check too (no AI_EXHAUSTED for a user who has no access anyway)", async () => {
    const u = await createUser(db, { username: `ag_${tag()}`, features: OFF });
    await setSetting(db, AI_KEYS.exhausted, { since: new Date().toISOString() });
    await expect(runAiCall({ db, api: null, cli: null }, u.id, "expand", async () => "x")).rejects.toMatchObject({ code: "FEATURE_OFF" });
  });

  it("a plain expand needs `ai`", async () => {
    const { owner, mapId, plainId } = await mapFor({ ai: false, search: true });
    const ai = countingAi();
    await expect(runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "expand", mapId, nodeId: plainId })).rejects.toMatchObject({
      code: "FEATURE_OFF", message: FEATURE_OFF_MESSAGES.ai,
    });
    expect(ai.calls).toEqual([]);
    expect(await usageCount(owner.id)).toBe(0);
  });

  it("a search expand with `ai` on but `search` off is refused (no fallback to a plain expand), quota untouched", async () => {
    const { owner, mapId, plainId, searchId } = await mapFor({ ai: true, search: false });
    const ai = countingAi();
    await expect(runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "expand", mapId, nodeId: searchId })).rejects.toMatchObject({
      code: "FEATURE_OFF", message: FEATURE_OFF_MESSAGES.search,
    });
    expect(ai.calls).toEqual([]);
    expect(await usageCount(owner.id)).toBe(0);
    // the same user's plain expand works
    const out = await runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "expand", mapId, nodeId: plainId });
    expect(out.feature).toBe("expand");
    expect(ai.calls).toEqual(["generate:expand"]);
    expect(await usageCount(owner.id)).toBe(1);
  });

  it("a search expand is gated by `search` alone", async () => {
    const { owner, mapId, searchId } = await mapFor({ ai: false, search: true });
    const ai = countingAi();
    const out = await runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "expand", mapId, nodeId: searchId });
    expect(out).toMatchObject({ feature: "expand", search: true });
    expect(ai.calls).toEqual(["search:expand"]);
  });

  it("a master with every column off still uses everything", async () => {
    const { owner, mapId, searchId } = await mapFor(OFF);
    await setSetting(db, MASTER_USER_IDS_KEY, [owner.id]);
    const ai = countingAi();
    expect(await runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "expand", mapId, nodeId: searchId })).toMatchObject({ search: true });
    expect(await runAiCall({ db, api: ai.client, cli: null }, owner.id, "meeting_final", async () => "ok")).toBe("ok");
  });
});

describe("meeting STT gate", () => {
  async function project(features: Partial<typeof OFF>) {
    const u = await createUser(db, { username: `mg_${tag()}`, features });
    const p = await createProjectFor(db, u.id, "회의");
    return { me: meetingSession(u), projectId: p.id };
  }

  it("creating a meeting needs the creator's own `meeting`", async () => {
    const { me, projectId } = await project({ ai: true, search: true, meeting: false });
    await expect(createMeeting(db, me, { projectId, title: "회의", source: "live", attendees: [] })).rejects.toMatchObject({
      code: "FEATURE_OFF", message: FEATURE_OFF_MESSAGES.meeting,
    });
    await grantFeatures(db, me.id, { meeting: true });
    expect((await createMeeting(db, me, { projectId, title: "회의", source: "live", attendees: [] })).id).toBeTruthy();
  });

  it("a transcription request and an upload follow the creator's `meeting`", async () => {
    const { me, projectId } = await project({});
    const m = await createMeeting(db, me, { projectId, title: "업로드", source: "upload", attendees: [] });
    await db.update(meeting).set({ status: "done" }).where(eq(meeting.id, m.id));
    await grantFeatures(db, me.id, { meeting: false });
    await expect(requestTranscription(db, me, m.id)).rejects.toMatchObject({ code: "FEATURE_OFF" });
    const q = { total: 1, name: "a.wav", size: 10, lastModified: 0 };
    await expect(listUploadParts(db, me, m.id, q)).rejects.toMatchObject({ code: "FEATURE_OFF" });
    await grantFeatures(db, me.id, { meeting: true });
    await expect(listUploadParts(db, me, m.id, q)).resolves.toBeDefined();
  });
});

describe("meeting gate: the creator decides, never the attendee", () => {
  it("an editor with every bundle off works on a meeting whose creator has `meeting`; the inverse is refused", async () => {
    const { owner, editor, projectId } = await meetingFixture(db);
    await grantFeatures(db, editor.id, OFF);
    const m = await createMeeting(db, owner, { projectId, title: "업로드", source: "upload", attendees: [] });
    const q = { total: 1, name: "a.wav", size: 10, lastModified: 0 };
    await expect(listUploadParts(db, editor, m.id, q)).resolves.toBeDefined();
    await db.update(meeting).set({ status: "done" }).where(eq(meeting.id, m.id));
    // past the gate: refused only because no audio was ever assembled
    await expect(requestTranscription(db, editor, m.id)).rejects.toMatchObject({ code: "VALIDATION" });
    // creator off, editor on
    await grantFeatures(db, owner.id, OFF);
    await grantFeatures(db, editor.id, { ai: true, search: true, meeting: true });
    await expect(requestTranscription(db, editor, m.id)).rejects.toMatchObject({ code: "FEATURE_OFF" });
    await db.update(meeting).set({ status: "ready" }).where(eq(meeting.id, m.id));
    await expect(listUploadParts(db, editor, m.id, q)).rejects.toMatchObject({ code: "FEATURE_OFF" });
  });
});

describe("admin: switches, masters", () => {
  let adminId: string;
  let adminCookie: string;
  let userCookie: string;
  const cookieOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const signIn = async (username: string) =>
    cookieOf(await auth.api.signInUsername({ body: { username, password: "password-1234" }, asResponse: true }));
  const put = (id: string, body: unknown, cookie?: string) =>
    featuresPUT(
      new Request(`http://localhost:9194/api/admin/users/${id}/features`, {
        method: "PUT",
        headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id }) },
    );

  beforeAll(async () => {
    adminId = (await createActiveUser(db, auth, { username: "fp_admin", password: "password-1234", nickname: "관리" }, { role: "admin" })).userId;
    await createActiveUser(db, auth, { username: "fp_plain", password: "password-1234", nickname: "일반" });
    adminCookie = await signIn("fp_admin");
    userCookie = await signIn("fp_plain");
  });

  it("an admin switches a user's bundles; omitted keys stay", async () => {
    const u = await createUser(db, { username: `sw_${tag()}`, features: OFF });
    const res = await put(u.id, { ai: true, meeting: true }, adminCookie);
    expect(res.status).toBe(200);
    expect((await res.json()).features).toEqual({ ai: true, search: false, meeting: true, storage: false });
    expect(await (await put(u.id, { ai: false }, adminCookie)).json()).toEqual({ features: { ai: false, search: false, meeting: true, storage: false } });
  });

  it("an admin may switch their own bundles", async () => {
    expect((await put(adminId, { search: true }, adminCookie)).status).toBe(200);
    expect((await getFeatures(db, adminId)).search).toBe(true);
  });

  it("non-admin 403, signed out 401, bad body 400, meeting AI user 404, unknown 404", async () => {
    const u = await createUser(db, { username: `sw_${tag()}`, features: OFF });
    expect((await put(u.id, { ai: true }, userCookie)).status).toBe(403);
    expect((await put(u.id, { ai: true })).status).toBe(401);
    expect((await put(u.id, { ai: "yes" }, adminCookie)).status).toBe(400);
    expect((await put(u.id, { other: true }, adminCookie)).status).toBe(400);
    expect((await put(MEETING_AI_USER_ID, { ai: true }, adminCookie)).status).toBe(404);
    expect((await put("nobody", { ai: true }, adminCookie)).status).toBe(404);
    expect((await getFeatures(db, u.id)).ai).toBe(false);
  });

  it("a master's switches cannot be changed, by anyone", async () => {
    const m = await createUser(db, { username: `ms_${tag()}`, role: "admin", features: OFF });
    await setSetting(db, MASTER_USER_IDS_KEY, [m.id, adminId]);
    const res = await put(m.id, { ai: false }, adminCookie); // even by another master
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("FORBIDDEN");
    await expect(setFeatures(db, m.id, m.id, { ai: false })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("only a master may ban a master or reset its password", async () => {
    const m = await createActiveUser(db, auth, { username: `mb_${tag()}`, password: "password-1234", nickname: "마스터" }, { role: "admin" });
    const other = await createActiveUser(db, auth, { username: `mo_${tag()}`, password: "password-1234", nickname: "마스터2" }, { role: "admin" });
    await setSetting(db, MASTER_USER_IDS_KEY, [m.userId]);
    await expect(setBanned(db, auth, adminId, m.userId, true, "x")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(resetPassword(db, auth, adminId, m.userId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const [row] = await db.select().from(user).where(eq(user.id, m.userId));
    expect(row.banned).toBe(false);
    expect(row.mustChangePassword).toBe(false);
    // another master may; self-ban stays refused
    await setSetting(db, MASTER_USER_IDS_KEY, [m.userId, other.userId]);
    await expect(setBanned(db, auth, m.userId, m.userId, true)).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(resetPassword(db, auth, other.userId, m.userId)).resolves.toMatchObject({ tempPassword: expect.any(String) });
    await setBanned(db, auth, other.userId, m.userId, true);
    // a non-master admin may still lift it
    await setBanned(db, auth, adminId, m.userId, false);
  });

  it("listUsers carries effective features and isMaster, never the meeting AI user", async () => {
    const plain = await createUser(db, { username: `lu_${tag()}`, features: { ai: true, search: false, meeting: false } });
    const m = await createUser(db, { username: `lu_${tag()}`, features: OFF });
    await setSetting(db, MASTER_USER_IDS_KEY, [m.id]);
    const rows = await listUsers(db);
    expect(rows.find((r) => r.id === plain.id)).toMatchObject({ features: { ai: true, search: false, meeting: false }, isMaster: false });
    expect(rows.find((r) => r.id === m.id)).toMatchObject({ features: { ai: true, search: true, meeting: true }, isMaster: true });
    expect(rows.some((r) => r.id === MEETING_AI_USER_ID)).toBe(false);
    expect(rows.find((r) => r.id === plain.id)).not.toHaveProperty("featAi");
  });

  it("GET /api/account/features answers the session user's own bundles", async () => {
    await setFeatures(db, adminId, (await db.select().from(user).where(eq(user.username, "fp_plain")))[0].id, { ai: true });
    const res = await myFeaturesGET(new Request("http://localhost:9194/api/account/features", { headers: { cookie: userCookie } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ features: { ai: true, search: false, meeting: false, storage: false }, isMaster: false });
    expect((await myFeaturesGET(new Request("http://localhost:9194/api/account/features"))).status).toBe(401);
  });
});

describe("migration 0015", () => {
  function dataStatements(): string[] {
    const text = fs.readFileSync(path.resolve(process.cwd(), "drizzle", "0015_feature_permissions.sql"), "utf8");
    return text.split("--> statement-breakpoint").map((s) => s.trim()).filter((s) => /^(INSERT|UPDATE)/i.test(s));
  }

  it("a fresh install has no masters and nothing fails", async () => {
    const fresh = await createTestDb();
    expect(await getSetting(fresh, MASTER_USER_IDS_KEY, "absent")).toBe("absent");
    for (const s of dataStatements()) await fresh.execute(sql.raw(s)); // again, still nobody: no row, no error
    expect(await getMasterUserIds(fresh)).toEqual([]);
  });

  it("seeds hoons and claude as masters, makes them admins, turns no switch on", async () => {
    const fresh = await createTestDb();
    const hoons = await createUser(fresh, { username: "hoons", features: OFF });
    const claude = await createUser(fresh, { username: "claude", features: OFF });
    const other = await createUser(fresh, { username: "someone", features: OFF });
    for (const s of dataStatements()) await fresh.execute(sql.raw(s));
    expect((await getMasterUserIds(fresh)).sort()).toEqual([hoons.id, claude.id].sort());
    const rows = await fresh.select().from(user);
    const by = Object.fromEntries(rows.map((r) => [r.username, r]));
    expect(by.hoons.role).toBe("admin");
    expect(by.claude.role).toBe("admin");
    expect(by.someone.role).toBe("user");
    for (const r of [by.hoons, by.claude, by.someone]) expect([r.featAi, r.featSearch, r.featMeeting]).toEqual([false, false, false]);
    expect(await isMaster(fresh, other.id)).toBe(false);
  });
});
