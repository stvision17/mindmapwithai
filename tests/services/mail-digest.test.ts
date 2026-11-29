import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser } from "../helpers/fixtures";
import type { DB } from "@/server/db/client";
import { appSetting, mailOutbox, project, projectMember, scheduleItem, user } from "@/server/db/schema";
import type { MailTransport } from "@/server/mail/config";
import { DIGEST_LAST_DATE_KEY, kstClock, runDigestIfDue } from "@/server/mail/digest";
import { runOutboxOnce } from "@/server/mail/outbox";
import { setMailPrefs } from "@/server/mail/recipients";
import { startMailWorker } from "@/server/mail/worker";
import { getSetting } from "@/server/services/settings";

let db: DB;
let n = 0;
const ENV_KEYS = ["MAIL_FAKE", "SMTP_HOST", "MAIL_FROM", "APP_URL"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

const TODAY = "2026-11-30";
/** `hh:mm` KST on TODAY as an instant. */
const kst = (hhmm: string, day = TODAY) => new Date(`${day}T${hhmm}:00+09:00`);

type Sent = { to: string; subject: string; text: string; html: string };
function stub() {
  const sent: Sent[] = [];
  const t: MailTransport & { sent: Sent[] } = { sent, async sendMail(m) { sent.push(m); } };
  return t;
}

beforeAll(async () => {
  db = await createTestDb();
});
beforeEach(async () => {
  delete process.env.MAIL_FAKE;
  process.env.SMTP_HOST = "smtp.invalid";
  process.env.MAIL_FROM = "mindmap@example.test";
  process.env.APP_URL = "https://mind.example.com";
  await db.delete(mailOutbox);
  await db.delete(scheduleItem);
  await db.delete(appSetting).where(eq(appSetting.key, DIGEST_LAST_DATE_KEY));
});
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

async function person(o: { role?: "user" | "admin"; email?: string | null } = {}) {
  const u = await createUser(db, { username: `dg_user${++n}`, role: o.role });
  await db.update(user).set({ contactEmail: o.email === undefined ? `d${n}@example.com` : o.email }).where(eq(user.id, u.id));
  return u.id;
}

async function item(projectId: string, createdBy: string, o: Partial<typeof scheduleItem.$inferInsert> = {}) {
  await db.insert(scheduleItem).values({ projectId, createdBy, title: `일정${++n}`, startDate: TODAY, endDate: TODAY, ...o });
}

const rows = () => db.select().from(mailOutbox);

describe("kstClock", () => {
  it("converts to Asia/Seoul date and hour", () => {
    expect(kstClock(new Date("2026-11-29T23:30:00Z"))).toEqual({ date: "2026-11-30", hour: 8 });
    expect(kstClock(new Date("2026-11-30T14:59:00Z"))).toEqual({ date: "2026-11-30", hour: 23 });
    expect(kstClock(new Date("2026-11-30T15:00:00Z"))).toEqual({ date: "2026-12-01", hour: 0 });
  });
});

describe("digest scope", () => {
  it("member projects only (admins get nothing extra), not done, starting or ending today; memo never included", async () => {
    const me = await person({ role: "admin" });
    const other = await person();
    const mine = await createProjectFor(db, me, "내프로젝트");
    const theirs = await createProjectFor(db, other, "남의프로젝트");
    await item(mine.id, me, { title: "오늘하루", memo: "비밀메모" });
    await item(mine.id, me, { title: "오늘시작", startDate: TODAY, endDate: "2026-12-05" });
    await item(mine.id, me, { title: "오늘끝", startDate: "2026-11-20", endDate: TODAY });
    await item(mine.id, me, { title: "가운데", startDate: "2026-11-20", endDate: "2026-12-05" });
    await item(mine.id, me, { title: "완료됨", status: "done" });
    await item(mine.id, me, { title: "내일", startDate: "2026-12-01", endDate: "2026-12-01" });
    await item(theirs.id, other, { title: "남의일정" });
    const deleted = await createProjectFor(db, me, "지운프로젝트");
    await db.update(project).set({ deletedAt: new Date() }).where(eq(project.id, deleted.id));
    await item(deleted.id, me, { title: "지운곳" });

    expect(await runDigestIfDue(db, kst("08:00"))).toBe(2);
    const mineRow = (await rows()).find((r) => r.userId === me)!;
    expect(mineRow.dedupeKey).toBe(`digest:${me}:${TODAY}`);
    expect(mineRow.text).toContain("[내프로젝트] 오늘하루 (2026-11-30–2026-11-30)");
    expect(mineRow.text).toContain("[내프로젝트] 오늘시작 (2026-11-30–2026-12-05)");
    expect(mineRow.text).toContain("[내프로젝트] 오늘끝 (2026-11-20–2026-11-30)");
    for (const absent of ["가운데", "완료됨", "내일", "남의일정", "지운곳", "비밀메모"]) {
      expect(mineRow.text).not.toContain(absent);
      expect(mineRow.html).not.toContain(absent);
    }
    expect(mineRow.text).toContain("https://mind.example.com/schedule");
  });

  it("no items → no mail; digest switched off or no address → no mail", async () => {
    const empty = await person();
    await createProjectFor(db, empty, "빈");
    const off = await person();
    const p = await createProjectFor(db, off, "꺼짐");
    await item(p.id, off);
    await setMailPrefs(db, off, { digest: false });
    const noAddr = await person({ email: null });
    const q = await createProjectFor(db, noAddr, "주소없음");
    await item(q.id, noAddr);
    await runDigestIfDue(db, kst("08:01"));
    expect(await rows()).toHaveLength(0);
    expect(await getSetting(db, DIGEST_LAST_DATE_KEY, null)).toBe(TODAY);
  });
});

describe("digest timing (Review 4)", () => {
  async function oneUserWithItem() {
    const u = await person();
    const p = await createProjectFor(db, u, "타이밍");
    await item(p.id, u);
    return u;
  }

  it("before 08:00 nothing; lastDate untouched", async () => {
    await oneUserWithItem();
    expect(await runDigestIfDue(db, kst("07:59"))).toBe(0);
    expect(await rows()).toHaveLength(0);
    expect(await getSetting(db, DIGEST_LAST_DATE_KEY, null)).toBeNull();
  });

  it("down at 08:00, started 09:30 → sent once; restart at 09:40 → no duplicate", async () => {
    await oneUserWithItem();
    const t = stub();
    const w1 = startMailWorker(db, { transport: t, now: () => kst("09:30"), tickMs: 3_600_000 })!;
    await w1.tick();
    await w1.stop();
    // the first tick ran at start; stop() waits for it
    expect(t.sent).toHaveLength(1);
    expect(await getSetting(db, DIGEST_LAST_DATE_KEY, null)).toBe(TODAY);
    const w2 = startMailWorker(db, { transport: t, now: () => kst("09:40"), tickMs: 3_600_000 })!;
    await w2.tick();
    await w2.stop();
    expect(t.sent).toHaveLength(1);
    expect(await rows()).toHaveLength(1);
  });

  it("even with lastDate lost, the dedupe key keeps it to one mail", async () => {
    await oneUserWithItem();
    await runDigestIfDue(db, kst("09:00"));
    await db.delete(appSetting).where(eq(appSetting.key, DIGEST_LAST_DATE_KEY));
    await runDigestIfDue(db, kst("09:10"));
    expect(await rows()).toHaveLength(1);
  });

  it("started at 13:00 → nothing that day (lastDate set); next morning sends again", async () => {
    await oneUserWithItem();
    expect(await runDigestIfDue(db, kst("13:00"))).toBe(0);
    expect(await rows()).toHaveLength(0);
    expect(await getSetting(db, DIGEST_LAST_DATE_KEY, null)).toBe(TODAY);
    expect(await runDigestIfDue(db, kst("11:00"))).toBe(0); // same day, already decided
    await db.update(scheduleItem).set({ startDate: "2026-12-01", endDate: "2026-12-01" });
    expect(await runDigestIfDue(db, kst("08:00", "2026-12-01"))).toBe(1);
  });

  it("12:00 sharp is already past the catch-up window", async () => {
    await oneUserWithItem();
    expect(await runDigestIfDue(db, kst("12:00"))).toBe(0);
    expect(await rows()).toHaveLength(0);
  });

  it("mail off → nothing and lastDate untouched; worker does not start", async () => {
    delete process.env.SMTP_HOST;
    await oneUserWithItem();
    expect(await runDigestIfDue(db, kst("09:00"))).toBe(0);
    expect(await getSetting(db, DIGEST_LAST_DATE_KEY, null)).toBeNull();
    expect(startMailWorker(db, { transport: stub() })).toBeNull();
  });
});

describe("digest send-time re-check", () => {
  it("left one of two projects after enqueue → that project's items are not sent", async () => {
    const u = await person();
    const owner = await person({ email: null });
    const a = await createProjectFor(db, owner, "A프로젝트");
    const b = await createProjectFor(db, owner, "B프로젝트");
    await db.insert(projectMember).values([
      { projectId: a.id, userId: u, role: "viewer" },
      { projectId: b.id, userId: u, role: "viewer" },
    ]);
    await item(a.id, owner, { title: "에이일" });
    await item(b.id, owner, { title: "비일" });
    await runDigestIfDue(db, kst("08:00"));
    expect((await rows())[0].text).toContain("에이일");
    await db.delete(projectMember).where(eq(projectMember.projectId, a.id));
    const t = stub();
    expect((await runOutboxOnce(db, t, kst("08:00"))).sent).toBe(1);
    expect(t.sent[0].text).toContain("비일");
    expect(t.sent[0].text).not.toContain("에이일");
    expect(t.sent[0].text).not.toContain("A프로젝트");
  });

  it("removed from every project after enqueue → nothing sent", async () => {
    const u = await person();
    const owner = await person({ email: null });
    const a = await createProjectFor(db, owner, "C");
    await db.insert(projectMember).values({ projectId: a.id, userId: u, role: "viewer" });
    await item(a.id, owner);
    await runDigestIfDue(db, kst("08:00"));
    await db.delete(projectMember).where(eq(projectMember.projectId, a.id));
    const t = stub();
    expect(await runOutboxOnce(db, t, kst("08:00"))).toEqual({ sent: 0, retried: 0, dead: 1 });
    expect(t.sent).toHaveLength(0);
  });
});

describe("stale digest", () => {
  it("a digest still pending on a later day is dropped, never sent as today's", async () => {
    const u = await person();
    const p = await createProjectFor(db, u, "어제");
    await item(p.id, u);
    await runDigestIfDue(db, kst("08:00"));
    const t = stub();
    expect(await runOutboxOnce(db, t, kst("08:00", "2026-12-01"))).toEqual({ sent: 0, retried: 0, dead: 1 });
    expect(t.sent).toHaveLength(0);
  });
});

describe("worker stop", () => {
  it("stop() during a hung send returns promptly; rows not reached stay pending", async () => {
    const owner = await person({ email: null });
    const p = await createProjectFor(db, owner, "멈춤");
    for (let i = 0; i < 3; i++) {
      const u = await person();
      await db.insert(projectMember).values({ projectId: p.id, userId: u, role: "viewer" });
    }
    await item(p.id, owner);
    let entered!: () => void;
    const started = new Promise<void>((r) => (entered = r));
    const hung: MailTransport = {
      sendMail: () => {
        entered();
        return new Promise(() => {}); // never answers
      },
    };
    const w = startMailWorker(db, { transport: hung, now: () => kst("08:30"), tickMs: 3_600_000, stopWaitMs: 200 })!;
    await started;
    const t0 = Date.now();
    await w.stop();
    expect(Date.now() - t0).toBeLessThan(1_000);
    const r = await rows();
    expect(r).toHaveLength(3);
    expect(r.every((x) => x.status === "pending")).toBe(true);
  });
});
