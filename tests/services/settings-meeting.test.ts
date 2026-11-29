import { EventEmitter } from "node:events";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "../helpers/testDb";
import type { DB } from "@/server/db/client";
import { meeting } from "@/server/db/schema";
import { createAuth, type Auth } from "@/server/auth/auth";
import { createActiveUser } from "@/server/services/accounts";
import { getSetting, setSetting } from "@/server/services/settings";
import { meetingSettings, monthlyLimitReached } from "@/server/meetings/service";
import { createProjectFor } from "../helpers/fixtures";
import { GET as settingsGET, PUT as settingsPUT } from "@/app/api/admin/settings/route";

let db: DB;
let auth: Auth;
let adminCookie: string;
let userId: string;
const saved = { fake: process.env.STT_FAKE, on: process.env.MEETINGS_ENABLED };

const cookieOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const url = "http://localhost:9194/api/admin/settings";
const get = () => settingsGET(new Request(url, { headers: { cookie: adminCookie } }));
const put = (body: unknown) =>
  settingsPUT(new Request(url, { method: "PUT", headers: { cookie: adminCookie, "content-type": "application/json" }, body: JSON.stringify(body) }));

beforeAll(async () => {
  db = await createTestDb();
  auth = createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:9194" });
  await createActiveUser(db, auth, { username: "set_adm", password: "password-1234", nickname: "관리" }, { role: "admin" });
  userId = (await createActiveUser(db, auth, { username: "set_user", password: "password-1234", nickname: "일반" })).userId;
  globalThis.__mindmapRuntime = { events: new EventEmitter(), collab: null, db } as never;
  globalThis.__mindmapAuth = auth;
  adminCookie = cookieOf(await auth.api.signInUsername({ body: { username: "set_adm", password: "password-1234" }, asResponse: true }));
});

afterEach(() => {
  if (saved.fake === undefined) delete process.env.STT_FAKE;
  else process.env.STT_FAKE = saved.fake;
  if (saved.on === undefined) delete process.env.MEETINGS_ENABLED;
  else process.env.MEETINGS_ENABLED = saved.on;
});

const meetingsOn = () => {
  process.env.MEETINGS_ENABLED = "1";
};
const meetingsOff = () => {
  delete process.env.MEETINGS_ENABLED;
  delete process.env.STT_FAKE;
};

const valid = {
  maxMinutes: 90,
  extendMinutes: 15,
  warnBeforeMinutes: 3,
  hardCapMinutes: 240,
  maxConcurrent: 2,
  monthlyMinutesPerUser: 0,
  interimMinutes: 7,
  uploadMaxMinutes: 300,
  uploadMaxBytes: 2 * 1024 ** 3,
  sttModel: "large-v3",
};

describe("admin settings: meetings", () => {
  it("meeting settings round-trip and reject out-of-range", async () => {
    meetingsOn();
    const r = await put({ meeting: valid });
    expect(r.status).toBe(200);
    expect((await r.json()).meeting).toEqual(valid);
    expect((await (await get()).json()).meeting).toEqual(valid);
    expect(await meetingSettings(db)).toEqual(valid);

    const bad: [string, unknown][] = [
      ["maxMinutes", 9], ["maxMinutes", 181], ["extendMinutes", 4], ["extendMinutes", 61],
      ["warnBeforeMinutes", 0], ["warnBeforeMinutes", 16], ["hardCapMinutes", 59], ["hardCapMinutes", 601],
      ["maxConcurrent", 0], ["maxConcurrent", 7], ["monthlyMinutesPerUser", -1], ["monthlyMinutesPerUser", 100_001],
      ["interimMinutes", 0], ["interimMinutes", 31], ["uploadMaxMinutes", 9], ["uploadMaxMinutes", 601],
      ["uploadMaxBytes", 10 * 1024 ** 2 - 1], ["uploadMaxBytes", 4 * 1024 ** 3 + 1],
      ["maxMinutes", 30.5], ["maxMinutes", "60"], ["sttModel", "tiny"], ["sttModel", 3],
    ];
    for (const [k, v] of bad) {
      const res = await put({ meeting: { [k]: v } });
      expect(res.status, `${k}=${String(v)}`).toBe(400);
    }
    // nothing of a rejected request is written, the AI limit included
    expect((await put({ aiMonthlyLimit: 5, meeting: { maxMinutes: 500 } })).status).toBe(400);
    expect((await (await get()).json()).aiMonthlyLimit).not.toBe(5);
    expect(await meetingSettings(db)).toEqual(valid);
    // the limit values are accepted at both ends
    expect((await put({ meeting: { uploadMaxBytes: 10 * 1024 ** 2, monthlyMinutesPerUser: 100_000 } })).status).toBe(200);
    expect((await put({ meeting: { uploadMaxBytes: 4 * 1024 ** 3, hardCapMinutes: 600, maxMinutes: 180 } })).status).toBe(200);
    // a hard cap below the recording length is refused
    expect((await put({ meeting: { maxMinutes: 120, hardCapMinutes: 60 } })).status).toBe(400);
    // the AI limit alone still works as before
    const ai = await put({ aiMonthlyLimit: 250 });
    expect(ai.status).toBe(200);
    expect((await ai.json()).aiMonthlyLimit).toBe(250);
  });

  it("with meetings off, GET has no meeting section and PUT refuses meeting keys", async () => {
    meetingsOff();
    const body = await (await get()).json();
    expect(body).toHaveProperty("aiMonthlyLimit");
    expect(body).not.toHaveProperty("meeting");
    expect((await put({ meeting: { maxMinutes: 60 } })).status).toBe(400);
    expect(await getSetting(db, "meeting.maxMinutes", null)).not.toBe(60);
  });

  it("monthly limit 0 means unlimited", async () => {
    await setSetting(db, "meeting.monthlyMinutesPerUser", 0);
    expect((await meetingSettings(db)).monthlyMinutesPerUser).toBe(0);
    const p = await createProjectFor(db, userId, "월 한도");
    const now = new Date();
    await db.insert(meeting).values({ projectId: p.id, createdBy: userId, title: "긴 회의", source: "upload", status: "done", limitSec: 3600, durationMs: 10_000 * 60_000, createdAt: now });
    // 10,000 minutes used this month, limit 0: still allowed (live start counts 0 extra, an upload its own length)
    expect(await monthlyLimitReached(db, userId, now, 0)).toBe(false);
    expect(await monthlyLimitReached(db, userId, now, 120)).toBe(false);
    // with a real limit the same use is over
    await setSetting(db, "meeting.monthlyMinutesPerUser", 600);
    expect(await monthlyLimitReached(db, userId, now, 0)).toBe(true);
    await setSetting(db, "meeting.monthlyMinutesPerUser", -3); // a bad stored value falls back to the default
    expect((await meetingSettings(db)).monthlyMinutesPerUser).toBe(600);
  });
});
