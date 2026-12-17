import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb } from "../helpers/testDb";
import { createMapRow, createProjectFor, createUser } from "../helpers/fixtures";
import type { DB } from "@/server/db/client";
import { mailOutbox, mapMember, projectMember, user } from "@/server/db/schema";
import type { MailTransport } from "@/server/mail/config";
import { mailEnabled } from "@/server/mail/config";
import {
  CLAIM_LIMIT,
  enqueueMail,
  inviteKey,
  purgeOutbox,
  runOutboxOnce,
} from "@/server/mail/outbox";
import { getMailPrefs, setMailPrefs } from "@/server/mail/recipients";
import { notifyInvite } from "@/server/mail/notify";
import { brand } from "@/brand";

let db: DB;
let n = 0;
const ENV_KEYS = ["MAIL_FAKE", "SMTP_HOST", "MAIL_FROM", "APP_URL"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

type Sent = { from: string; to: string; subject: string; text: string; html: string };
function stub(fail: false | { code: string } = false) {
  const sent: Sent[] = [];
  const t: MailTransport & { sent: Sent[]; fail: false | { code: string } } = {
    sent,
    fail,
    async sendMail(m) {
      if (t.fail) throw Object.assign(new Error("530 internal detail"), { code: t.fail.code });
      sent.push(m);
    },
  };
  return t;
}

function mailOn() {
  delete process.env.MAIL_FAKE;
  process.env.SMTP_HOST = "smtp.invalid";
  process.env.MAIL_FROM = "mindmap@example.test";
  process.env.APP_URL = "https://mind.example.com";
}

beforeAll(async () => {
  db = await createTestDb();
});
beforeEach(async () => {
  mailOn();
  await db.delete(mailOutbox);
});
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

async function person(o: { email?: string | null; role?: "user" | "admin"; status?: "pending" | "active" } = {}) {
  const u = await createUser(db, { username: `mo_user${++n}`, role: o.role, status: o.status });
  const email = o.email === undefined ? `u${n}@example.com` : o.email;
  await db.update(user).set({ contactEmail: email }).where(eq(user.id, u.id));
  return u.id;
}

const mail = (userId: string, key = `invite:project:p:${userId}:${++n}`) => ({
  kind: "invite" as const,
  userId,
  dedupeKey: key,
  subject: "s",
  text: "t",
  html: "<p>h</p>",
});

/** An invite row whose target (a project the user belongs to) exists. */
async function inviteRow(userId: string, now = new Date()) {
  const owner = await person();
  const p = await createProjectFor(db, owner, `P${++n}`);
  await db.insert(projectMember).values({ projectId: p.id, userId, role: "editor" });
  await enqueueMail(db, { ...mail(userId, inviteKey("project", p.id, userId, `d${++n}`)) }, now);
  return p;
}

const rows = () => db.select().from(mailOutbox);

describe("mail off", () => {
  it("no SMTP_HOST / MAIL_FROM → disabled, nothing queued, nothing sent", async () => {
    delete process.env.SMTP_HOST;
    expect(mailEnabled()).toBe(false);
    const u = await person();
    await enqueueMail(db, mail(u));
    expect(await rows()).toHaveLength(0);
    process.env.SMTP_HOST = "smtp.invalid";
    delete process.env.MAIL_FROM;
    expect(mailEnabled()).toBe(false);
    await notifyInvite(db, { actorId: await person(), inviteeId: u, target: "project", targetId: "nope" });
    expect(await rows()).toHaveLength(0);
    expect(await runOutboxOnce(db, stub())).toEqual({ sent: 0, retried: 0, dead: 0 });
  });
});

describe("enqueue", () => {
  it("dedupe_key: the same key twice is one row", async () => {
    const u = await person();
    const m = mail(u);
    await enqueueMail(db, m);
    await enqueueMail(db, { ...m, subject: "other" });
    const r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ status: "pending", attempts: 0, subject: "s" });
  });

  it("no address, a bad address, a pending or banned account, or the kind switched off → nothing", async () => {
    await enqueueMail(db, mail(await person({ email: null })));
    await enqueueMail(db, mail(await person({ email: "a@b\r\nBcc: x@y.z" })));
    await enqueueMail(db, mail(await person({ status: "pending" })));
    const banned = await person();
    await db.update(user).set({ banned: true }).where(eq(user.id, banned));
    await enqueueMail(db, mail(banned));
    const off = await person();
    await setMailPrefs(db, off, { invite: false });
    await enqueueMail(db, mail(off));
    // signup alerts only to admins
    await enqueueMail(db, { ...mail(await person()), kind: "signup" });
    expect(await rows()).toHaveLength(0);
  });

  it("prefs default to on, are created lazily and keep other fields", async () => {
    const u = await person();
    expect(await getMailPrefs(db, u)).toEqual({ invite: true, digest: true, meeting_report: true, signup: true });
    await setMailPrefs(db, u, { digest: false });
    await setMailPrefs(db, u, { invite: false });
    expect(await getMailPrefs(db, u)).toEqual({ invite: false, digest: false, meeting_report: true, signup: true });
  });
});

describe("worker pass", () => {
  it("sends a due row from MAIL_FROM to the stored address and marks it sent", async () => {
    const u = await person({ email: "me@example.com" });
    await inviteRow(u);
    const t = stub();
    expect(await runOutboxOnce(db, t)).toEqual({ sent: 1, retried: 0, dead: 0 });
    expect(t.sent).toEqual([{ from: "mindmap@example.test", to: "me@example.com", subject: "s", text: "t", html: "<p>h</p>" }]);
    const [r] = await rows();
    expect(r.status).toBe("sent");
    expect(r.sentAt).toBeInstanceOf(Date);
    expect(await runOutboxOnce(db, t)).toEqual({ sent: 0, retried: 0, dead: 0 });
  });

  it("Review 2: removed from the project after enqueue → never sent (dead with a reason)", async () => {
    const u = await person();
    const p = await inviteRow(u);
    await db.delete(projectMember).where(eq(projectMember.projectId, p.id));
    const t = stub();
    expect(await runOutboxOnce(db, t)).toEqual({ sent: 0, retried: 0, dead: 1 });
    expect(t.sent).toHaveLength(0);
    const [r] = await rows();
    expect(r.status).toBe("dead");
    expect(r.lastError).toBeTruthy();
  });

  it("map invite: removed from the map after enqueue → never sent", async () => {
    const owner = await person();
    const u = await person();
    const p = await createProjectFor(db, owner, "MP");
    const m = await createMapRow(db, p.id, owner, "맵");
    await db.insert(mapMember).values({ mapId: m.id, userId: u, role: "viewer" });
    await enqueueMail(db, mail(u, inviteKey("map", m.id, u, "d")));
    await db.delete(mapMember).where(eq(mapMember.mapId, m.id));
    const t = stub();
    expect((await runOutboxOnce(db, t)).dead).toBe(1);
    expect(t.sent).toHaveLength(0);
  });

  it("Review 5: contact email changed after enqueue → the old address never gets it", async () => {
    const u = await person({ email: "old@example.com" });
    await inviteRow(u);
    await db.update(user).set({ contactEmail: "new@example.com" }).where(eq(user.id, u));
    const t = stub();
    expect((await runOutboxOnce(db, t)).dead).toBe(1);
    expect(t.sent).toHaveLength(0);
  });

  it("pref switched off or account banned after enqueue → dead", async () => {
    const a = await person();
    await inviteRow(a);
    await setMailPrefs(db, a, { invite: false });
    const b = await person();
    await inviteRow(b);
    await db.update(user).set({ banned: true }).where(eq(user.id, b));
    const t = stub();
    expect(await runOutboxOnce(db, t)).toEqual({ sent: 0, retried: 0, dead: 2 });
    expect(t.sent).toHaveLength(0);
  });

  it("failures retry after 1, 5 and 30 minutes; the 4th failure gives up; server text is never stored", async () => {
    const u = await person();
    const t0 = new Date("2026-11-30T00:00:00Z");
    await inviteRow(u, t0);
    const t = stub({ code: "ECONNECTION" });
    const at = (ms: number) => new Date(t0.getTime() + ms);
    const M = 60_000;
    expect(await runOutboxOnce(db, t, t0)).toEqual({ sent: 0, retried: 1, dead: 0 });
    let [r] = await rows();
    expect(r.attempts).toBe(1);
    expect(r.nextAt.getTime()).toBe(at(M).getTime());
    expect(r.lastError).not.toContain("internal detail");
    // not due yet
    expect(await runOutboxOnce(db, t, at(M - 1))).toEqual({ sent: 0, retried: 0, dead: 0 });
    expect((await runOutboxOnce(db, t, at(M))).retried).toBe(1);
    [r] = await rows();
    expect(r.nextAt.getTime()).toBe(at(6 * M).getTime());
    expect((await runOutboxOnce(db, t, at(6 * M))).retried).toBe(1);
    [r] = await rows();
    expect(r.nextAt.getTime()).toBe(at(36 * M).getTime());
    expect(await runOutboxOnce(db, t, at(36 * M))).toEqual({ sent: 0, retried: 0, dead: 1 });
    [r] = await rows();
    expect(r).toMatchObject({ status: "dead", attempts: 4 });
    expect(await runOutboxOnce(db, t, at(999 * M))).toEqual({ sent: 0, retried: 0, dead: 0 });
  });

  it("a retry that then succeeds is sent", async () => {
    const u = await person();
    const t0 = new Date("2026-11-30T00:00:00Z");
    await inviteRow(u, t0);
    const t = stub({ code: "ETIMEDOUT" });
    await runOutboxOnce(db, t, t0);
    t.fail = false;
    expect((await runOutboxOnce(db, t, new Date(t0.getTime() + 60_000))).sent).toBe(1);
  });

  it(`claims at most ${CLAIM_LIMIT} rows per pass; claimed rows are leased (a second worker skips them)`, async () => {
    const owner = await person();
    const p = await createProjectFor(db, owner, "Many");
    const ids: string[] = [];
    for (let i = 0; i < CLAIM_LIMIT + 5; i++) {
      const u = await person();
      ids.push(u);
      await db.insert(projectMember).values({ projectId: p.id, userId: u, role: "viewer" });
      await enqueueMail(db, mail(u, inviteKey("project", p.id, u, "d")));
    }
    let inner: { sent: number } | null = null;
    const second = stub();
    const first = stub();
    const orig = first.sendMail;
    first.sendMail = async (m) => {
      // while the first worker sends, a second pass runs: it gets only the 5 rows the first did not claim
      if (!inner) inner = await runOutboxOnce(db, second);
      return orig(m);
    };
    expect((await runOutboxOnce(db, first)).sent).toBe(CLAIM_LIMIT);
    expect(inner!.sent).toBe(5);
    expect(new Set([...first.sent, ...second.sent].map((s) => s.to)).size).toBe(CLAIM_LIMIT + 5);
  });

  it("purges sent and dead rows older than 30 days, keeps newer and pending ones", async () => {
    const u = await person();
    const now = new Date("2026-11-30T00:00:00Z");
    const old = new Date(now.getTime() - 31 * 86_400_000);
    const recent = new Date(now.getTime() - 29 * 86_400_000);
    const base = { kind: "invite" as const, userId: u, toAddr: "a@b.co", subject: "s", text: "t", html: "h" };
    await db.insert(mailOutbox).values([
      { ...base, dedupeKey: "k1", status: "sent", createdAt: old },
      { ...base, dedupeKey: "k2", status: "dead", createdAt: old },
      { ...base, dedupeKey: "k3", status: "sent", createdAt: recent },
      { ...base, dedupeKey: "k4", status: "pending", createdAt: old },
    ]);
    expect(await purgeOutbox(db, now)).toBe(2);
    expect((await rows()).map((r) => r.dedupeKey).sort()).toEqual(["k3", "k4"]);
  });
});

describe("invite hook", () => {
  it("Review 3: a map named a\\r\\nBcc: x@y gives a single-line subject; one mail per invitee per day", async () => {
    const owner = await person();
    await db.update(user).set({ name: "주인" }).where(eq(user.id, owner));
    const u = await person();
    const p = await createProjectFor(db, owner, "P");
    const m = await createMapRow(db, p.id, owner, "a\r\nBcc: x@y");
    await db.insert(mapMember).values({ mapId: m.id, userId: u, role: "editor" });
    const now = new Date("2026-11-30T01:00:00Z");
    await notifyInvite(db, { actorId: owner, inviteeId: u, target: "map", targetId: m.id }, now);
    await notifyInvite(db, { actorId: owner, inviteeId: u, target: "map", targetId: m.id }, now);
    const r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0].dedupeKey).toBe(`invite:map:${m.id}:${u}:2026-11-30`);
    const t = stub();
    await runOutboxOnce(db, t, now);
    expect(t.sent[0].subject).toBe(`${brand.mailPrefix}주인님이 a Bcc: x@y에 초대했어요`);
    expect(t.sent[0].subject).not.toMatch(/[\r\n]/);
    expect(t.sent[0].text).toContain(`https://mind.example.com/maps/${m.id}`);
  });

  it("no APP_URL → nothing queued", async () => {
    delete process.env.APP_URL;
    const owner = await person();
    const u = await person();
    const p = await createProjectFor(db, owner, "P");
    await db.insert(projectMember).values({ projectId: p.id, userId: u, role: "editor" });
    await notifyInvite(db, { actorId: owner, inviteeId: u, target: "project", targetId: p.id });
    expect(await rows()).toHaveLength(0);
  });
});
