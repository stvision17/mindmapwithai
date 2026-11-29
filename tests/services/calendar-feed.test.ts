import { beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createTestDb } from "../helpers/testDb";
import { createMapRow, createProjectFor } from "../helpers/fixtures";
import type { DB } from "@/server/db/client";
import { calendarFeed, map, project, projectMember, scheduleItem, user } from "@/server/db/schema";
import { createAuth } from "@/server/auth/auth";
import { changeOwnPassword, createActiveUser, resetPassword, setBanned } from "@/server/services/accounts";
import { issueToken, listTokens, resolveToken } from "@/server/services/apiTokens";
import { feedEvents, feedStatus, issueFeed, resolveFeed, revokeFeed } from "@/server/services/calendarFeed";
import { buildCalendar } from "@/lib/ics";

let db: DB;
let n = 0;
const auth = () => createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:9194" });
const TODAY = "2026-11-29";

beforeAll(async () => {
  db = await createTestDb();
});

async function newUser() {
  const { userId } = await createActiveUser(db, auth(), { username: `cal_user${++n}`, password: "password-1234", nickname: "c" });
  return userId;
}

async function addItem(
  projectId: string,
  createdBy: string,
  o: Partial<typeof scheduleItem.$inferInsert> = {},
) {
  const [row] = await db
    .insert(scheduleItem)
    .values({ projectId, createdBy, title: `일정${++n}`, startDate: TODAY, endDate: TODAY, ...o })
    .returning();
  return row;
}

describe("calendar feed tokens", () => {
  it("issues a smm_cal_ token of 51 chars, stores only its sha-256 hash, and resolves it", async () => {
    const u = await newUser();
    const { token } = await issueFeed(db, u);
    expect(token.startsWith("smm_cal_")).toBe(true);
    expect(token).toHaveLength(51);
    const [row] = await db.select().from(calendarFeed).where(eq(calendarFeed.userId, u));
    expect(row.tokenHash).toBe(createHash("sha256").update(token).digest("hex"));
    expect(await resolveFeed(db, token)).toEqual({ userId: u });
  });

  it("issuing again replaces the feed: the first token stops resolving", async () => {
    const u = await newUser();
    const a = await issueFeed(db, u);
    await resolveFeed(db, a.token);
    const b = await issueFeed(db, u);
    expect(a.token).not.toBe(b.token);
    expect(await resolveFeed(db, a.token)).toBeNull();
    expect(await resolveFeed(db, b.token)).toEqual({ userId: u });
    expect(await db.select().from(calendarFeed).where(eq(calendarFeed.userId, u))).toHaveLength(1);
  });

  it("feedStatus reports createdAt / lastUsedAt; revokeFeed removes it", async () => {
    const u = await newUser();
    expect(await feedStatus(db, u)).toBeNull();
    const { token } = await issueFeed(db, u);
    const s1 = await feedStatus(db, u);
    expect(s1?.createdAt).toBeInstanceOf(Date);
    expect(s1?.lastUsedAt).toBeNull();
    await resolveFeed(db, token);
    expect((await feedStatus(db, u))?.lastUsedAt).toBeInstanceOf(Date);
    await revokeFeed(db, u);
    expect(await feedStatus(db, u)).toBeNull();
    expect(await resolveFeed(db, token)).toBeNull();
    await expect(revokeFeed(db, u)).resolves.toBeUndefined();
  });

  it("touches last_used_at at most once a minute", async () => {
    const u = await newUser();
    const { token } = await issueFeed(db, u);
    await resolveFeed(db, token);
    const [a] = await db.select().from(calendarFeed).where(eq(calendarFeed.userId, u));
    await resolveFeed(db, token);
    const [b] = await db.select().from(calendarFeed).where(eq(calendarFeed.userId, u));
    expect(b.lastUsedAt!.getTime()).toBe(a.lastUsedAt!.getTime());
    await db.update(calendarFeed).set({ lastUsedAt: new Date(Date.now() - 120_000) }).where(eq(calendarFeed.userId, u));
    await resolveFeed(db, token);
    const [c] = await db.select().from(calendarFeed).where(eq(calendarFeed.userId, u));
    expect(c.lastUsedAt!.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it("returns null for malformed, unknown, banned, pending and must-change-password", async () => {
    expect(await resolveFeed(db, "")).toBeNull();
    expect(await resolveFeed(db, "smm_cal_short")).toBeNull();
    expect(await resolveFeed(db, `smm_cal_${"A".repeat(43)}`)).toBeNull();
    const u = await newUser();
    const { token } = await issueFeed(db, u);
    await db.update(user).set({ banned: true }).where(eq(user.id, u));
    expect(await resolveFeed(db, token)).toBeNull();
    await db.update(user).set({ banned: false, status: "pending" }).where(eq(user.id, u));
    expect(await resolveFeed(db, token)).toBeNull();
    await db.update(user).set({ status: "active", mustChangePassword: true }).where(eq(user.id, u));
    expect(await resolveFeed(db, token)).toBeNull();
    await db.update(user).set({ mustChangePassword: false }).where(eq(user.id, u));
    expect(await resolveFeed(db, token)).toEqual({ userId: u });
  });

  it("is not an API token: not counted in the 5-token cap, not accepted by resolveToken", async () => {
    const u = await newUser();
    const { token } = await issueFeed(db, u);
    expect(await resolveToken(db, token)).toBeNull();
    for (let i = 0; i < 5; i++) await issueToken(db, u, `t${i}`);
    expect(await listTokens(db, u)).toHaveLength(5);
    expect(await resolveFeed(db, token)).toEqual({ userId: u });
    // and an API token is not a feed token
    const other = await newUser();
    const api = await issueToken(db, other, "x");
    expect(await resolveFeed(db, api.token)).toBeNull();
  });
});

describe("feed revocation on credential change", () => {
  it("changeOwnPassword deletes the feed", async () => {
    const u = await newUser();
    const { token } = await issueFeed(db, u);
    await changeOwnPassword(db, auth(), u, "password-1234", "password-5678");
    expect(await resolveFeed(db, token)).toBeNull();
    expect(await feedStatus(db, u)).toBeNull();
  });

  it("resetPassword deletes the feed (still dead after the flag is cleared)", async () => {
    const u = await newUser();
    const { token } = await issueFeed(db, u);
    await resetPassword(db, auth(), u, u);
    await db.update(user).set({ mustChangePassword: false }).where(eq(user.id, u));
    expect(await resolveFeed(db, token)).toBeNull();
    expect(await feedStatus(db, u)).toBeNull();
  });

  it("banning deletes the feed (still dead after unban)", async () => {
    const u = await newUser();
    const admin = await newUser();
    const { token } = await issueFeed(db, u);
    await setBanned(db, auth(), admin, u, true, "r");
    await setBanned(db, auth(), admin, u, false);
    expect(await resolveFeed(db, token)).toBeNull();
    expect(await feedStatus(db, u)).toBeNull();
  });
});

describe("feedEvents", () => {
  it("lists items of member projects only, with summary, description and exclusive end", async () => {
    const u = await newUser();
    const other = await newUser();
    const mine = await createProjectFor(db, u, "내팀");
    const theirs = await createProjectFor(db, other, "남의팀");
    const m = await createMapRow(db, mine.id, u, "기획 맵");
    const a = await addItem(mine.id, u, { title: "기획안", startDate: "2026-11-29", endDate: "2026-11-30", assignee: "김철수", mapId: m.id, memo: "비밀 메모" });
    const b = await addItem(mine.id, u, { title: "끝난 일", status: "done" });
    const c = await addItem(mine.id, u, { title: "진행 일", status: "in_progress" });
    await addItem(theirs.id, other, { title: "남의 일정" });

    const events = await feedEvents(db, u, TODAY, "https://example.test");
    expect(events.map((e) => e.uid).sort()).toEqual([a.id, b.id, c.id].map((id) => `${id}@stvision-mindmap`).sort());
    const ea = events.find((e) => e.uid.startsWith(a.id))!;
    expect(ea).toMatchObject({
      start: "2026-11-29",
      endExclusive: "2026-12-01",
      summary: "[내팀] 기획안",
      description: `상태: 예정\n담당: 김철수\n맵: https://example.test/maps/${m.id}`,
    });
    expect(ea.dtstamp.getTime()).toBe(a.createdAt.getTime());
    expect(events.find((e) => e.uid.startsWith(b.id))).toMatchObject({ summary: "✓ [내팀] 끝난 일", description: "상태: 완료" });
    expect(events.find((e) => e.uid.startsWith(c.id))?.description).toBe("상태: 진행 중");
    const ics = buildCalendar(events);
    expect(ics).not.toContain("비밀 메모");
    expect(ics).not.toContain("남의 일정");
  });

  it("drops items when the user leaves the project or the project is deleted", async () => {
    const u = await newUser();
    const owner = await newUser();
    const p = await createProjectFor(db, owner, "공유팀");
    await db.insert(projectMember).values({ projectId: p.id, userId: u, role: "editor" });
    await addItem(p.id, owner, { title: "공유 일정" });
    expect((await feedEvents(db, u, TODAY)).map((e) => e.summary)).toContain("[공유팀] 공유 일정");
    await db.delete(projectMember).where(and(eq(projectMember.projectId, p.id), eq(projectMember.userId, u)));
    expect(await feedEvents(db, u, TODAY)).toHaveLength(0);

    const q = await createProjectFor(db, u, "지울팀");
    await addItem(q.id, u, { title: "지울 일정" });
    expect(await feedEvents(db, u, TODAY)).toHaveLength(1);
    await db.update(project).set({ deletedAt: new Date() }).where(eq(project.id, q.id));
    expect(await feedEvents(db, u, TODAY)).toHaveLength(0);
  });

  it("an admin gets only projects they are a member of", async () => {
    const admin = await newUser();
    await db.update(user).set({ role: "admin" }).where(eq(user.id, admin));
    const other = await newUser();
    const own = await createProjectFor(db, admin, "관리자팀");
    const notMine = await createProjectFor(db, other, "다른팀");
    await addItem(own.id, admin, { title: "관리자 일" });
    await addItem(notMine.id, other, { title: "남의 일" });
    expect((await feedEvents(db, admin, TODAY)).map((e) => e.summary)).toEqual(["[관리자팀] 관리자 일"]);
  });

  it("keeps the window from today-183 days (end) to today+731 days (start)", async () => {
    const u = await newUser();
    const p = await createProjectFor(db, u, "창");
    // today-183 = 2026-05-30, today+731 = 2028-11-29
    await addItem(p.id, u, { title: "old-in", startDate: "2026-05-01", endDate: "2026-05-30" });
    await addItem(p.id, u, { title: "old-out", startDate: "2026-05-01", endDate: "2026-05-29" });
    await addItem(p.id, u, { title: "far-in", startDate: "2028-11-29", endDate: "2028-12-05" });
    await addItem(p.id, u, { title: "far-out", startDate: "2028-11-30", endDate: "2028-12-05" });
    await addItem(p.id, u, { title: "long", startDate: "2020-01-01", endDate: "2030-01-01" });
    const titles = (await feedEvents(db, u, TODAY)).map((e) => e.summary.replace("[창] ", "")).sort();
    expect(titles).toEqual(["far-in", "long", "old-in"]);
  });

  it("drops the 맵 line when the linked map was moved to another project", async () => {
    const u = await newUser();
    const p = await createProjectFor(db, u, "원래팀");
    const q = await createProjectFor(db, u, "옮긴팀");
    const m = await createMapRow(db, p.id, u, "옮길 맵");
    await addItem(p.id, u, { title: "맵 연결", mapId: m.id });
    expect((await feedEvents(db, u, TODAY, "https://x.test"))[0].description).toContain(`맵: https://x.test/maps/${m.id}`);
    await db.update(map).set({ projectId: q.id }).where(eq(map.id, m.id));
    const [e] = await feedEvents(db, u, TODAY, "https://x.test");
    expect(e.description).toBe("상태: 예정");
  });

  it("omits 담당 and 맵 lines when absent and escapes special characters in the output", async () => {
    const u = await newUser();
    const p = await createProjectFor(db, u, "a,b");
    await addItem(p.id, u, { title: "x;y\\z" });
    const [e] = await feedEvents(db, u, TODAY);
    expect(e.description).toBe("상태: 예정");
    expect(buildCalendar([e])).toContain("SUMMARY:[a\\,b] x\\;y\\\\z\r\n");
  });
});

describe("feed HTTP handler", () => {
  it("serves the calendar with the right headers; 404 for unknown/malformed/revoked", async () => {
    const { createFeedHandler } = await import("@/server/calendarFeedHttp");
    const h = createFeedHandler({ db: () => db });
    const u = await newUser();
    const p = await createProjectFor(db, u, "HTTP팀");
    await addItem(p.id, u, { title: "보이는 일정", memo: "숨은 메모", startDate: new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(new Date()) });
    const { token } = await issueFeed(db, u);
    const ok = await h(`${token}.ics`, "1.1.1.1", "http://app.test");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
    expect(ok.headers.get("cache-control")).toBe("private, max-age=300");
    expect(ok.headers.get("content-disposition")).toBe('inline; filename="stvision.ics"');
    const body = await ok.text();
    expect(body).toContain("BEGIN:VCALENDAR");
    expect(body).toContain("보이는 일정");
    expect(body).not.toContain("숨은 메모");

    const bodies = new Set<string>();
    for (const file of [`${token}`, "nope.ics", `smm_cal_${"B".repeat(43)}.ics`]) {
      const r = await h(file, "2.2.2.2", "");
      expect(r.status).toBe(404);
      bodies.add(await r.text());
    }
    await db.update(user).set({ banned: true }).where(eq(user.id, u));
    const banned = await h(`${token}.ics`, "2.2.2.2", "");
    expect(banned.status).toBe(404);
    bodies.add(await banned.text());
    expect(bodies.size).toBe(1);
  });

  it("limits unknown tokens to 20/min per IP and a valid feed to 60/min", async () => {
    const { createFeedHandler } = await import("@/server/calendarFeedHttp");
    let t = 1_000_000;
    const h = createFeedHandler({ db: () => db, now: () => t });
    for (let i = 0; i < 20; i++) expect((await h("x.ics", "3.3.3.3", "")).status).toBe(404);
    const limited = await h("x.ics", "3.3.3.3", "");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await h("x.ics", "4.4.4.4", "")).status).toBe(404);

    const u = await newUser();
    const { token } = await issueFeed(db, u);
    for (let i = 0; i < 60; i++) expect((await h(`${token}.ics`, "3.3.3.3", "")).status).toBe(200);
    expect((await h(`${token}.ics`, "5.5.5.5", "")).status).toBe(429);
    t += 61_000;
    expect((await h(`${token}.ics`, "5.5.5.5", "")).status).toBe(200);
    expect((await h("x.ics", "3.3.3.3", "")).status).toBe(404);
  });
});
