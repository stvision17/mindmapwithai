import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb } from "../helpers/testDb";
import { createMapRow, createProjectFor } from "../helpers/fixtures";
import type { DB } from "@/server/db/client";
import { mailOutbox, user } from "@/server/db/schema";
import { createAuth } from "@/server/auth/auth";
import { createActiveUser, signUp } from "@/server/services/accounts";
import { inviteToMap, inviteToProject } from "@/server/services/invites";
import { SIGNUP_ALERTS_PER_HOUR } from "@/server/mail/outbox";
import { notifySignup } from "@/server/mail/notify";
import { setMailPrefs } from "@/server/mail/recipients";
import { brand } from "@/brand";

let db: DB;
let n = 0;
const auth = () => createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:9194" });
const ENV_KEYS = ["MAIL_FAKE", "SMTP_HOST", "MAIL_FROM", "APP_URL"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

beforeAll(async () => {
  db = await createTestDb();
});
beforeEach(async () => {
  process.env.MAIL_FAKE = "1";
  process.env.APP_URL = "https://mind.example.com";
  await db.delete(mailOutbox);
});
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

async function person(o: { role?: "user" | "admin"; email?: string; nickname?: string } = {}) {
  const username = `me_user${++n}`;
  const { userId } = await createActiveUser(
    db,
    auth(),
    { username, password: "password-1234", nickname: o.nickname ?? username, contactEmail: o.email ?? `${username}@example.com` },
    { role: o.role },
  );
  return { id: userId, username };
}

const rows = (kind?: string) =>
  db.select().from(mailOutbox).then((r) => (kind ? r.filter((x) => x.kind === kind) : r));

describe("invite hooks", () => {
  it("inviteToProject queues one invite for a new member; a role change does not", async () => {
    const owner = await person({ nickname: "주인장" });
    const guest = await person();
    const p = await createProjectFor(db, owner.id, "기획팀");
    await inviteToProject(db, owner.id, p.id, guest.username, "editor");
    const [r] = await rows("invite");
    expect(r).toMatchObject({ userId: guest.id, toAddr: `${guest.username}@example.com` });
    expect(r.subject).toBe(`${brand.mailPrefix}주인장님이 기획팀에 초대했어요`);
    expect(r.text).toContain(`https://mind.example.com/projects/${p.id}`);
    await db.delete(mailOutbox);
    await inviteToProject(db, owner.id, p.id, guest.username, "viewer");
    expect(await rows()).toHaveLength(0);
  });

  it("inviteToMap queues an invite with the map link", async () => {
    const owner = await person();
    const guest = await person();
    const p = await createProjectFor(db, owner.id, "팀");
    const m = await createMapRow(db, p.id, owner.id, "로드맵");
    await inviteToMap(db, owner.id, m.id, guest.username, "viewer");
    const [r] = await rows("invite");
    expect(r.subject).toContain("로드맵에 초대했어요");
    expect(r.text).toContain(`https://mind.example.com/maps/${m.id}`);
  });

  it("mail off: invites still work and queue nothing", async () => {
    delete process.env.MAIL_FAKE;
    const owner = await person();
    const guest = await person();
    const p = await createProjectFor(db, owner.id, "끔");
    await inviteToProject(db, owner.id, p.id, guest.username, "editor");
    expect(await rows()).toHaveLength(0);
  });
});

describe("signup hook", () => {
  it("a pending signup alerts every active, non-banned admin with an address and the signup switch on", async () => {
    await db.update(user).set({ role: "user" }).where(eq(user.role, "admin"));
    const a1 = await person({ role: "admin" });
    const a2 = await person({ role: "admin" });
    const banned = await person({ role: "admin" });
    await db.update(user).set({ banned: true }).where(eq(user.id, banned.id));
    const off = await person({ role: "admin" });
    await setMailPrefs(db, off.id, { signup: false });
    await person(); // a plain user gets nothing
    const { userId } = await signUp(db, auth(), { username: `new_${++n}`, password: "password-1234", nickname: "새사람" });
    const r = await rows("signup");
    expect(r.map((x) => x.userId).sort()).toEqual([a1.id, a2.id].sort());
    expect(r[0].subject).toBe(`${brand.mailPrefix}새 가입 신청: 새사람 (new_${n})`);
    expect(r[0].text).toContain("https://mind.example.com/admin");
    expect(r[0].dedupeKey).toMatch(new RegExp(`^signup:${userId}:`));
  });

  it(`at most ${SIGNUP_ALERTS_PER_HOUR} alerts per admin per hour`, async () => {
    await db.update(user).set({ role: "user" }).where(eq(user.role, "admin"));
    const a = await person({ role: "admin" });
    const t0 = new Date("2026-11-30T00:00:00Z");
    for (let i = 0; i < SIGNUP_ALERTS_PER_HOUR + 3; i++) {
      const u = await person();
      await notifySignup(db, u.id, new Date(t0.getTime() + i * 60_000));
    }
    expect((await rows("signup")).filter((x) => x.userId === a.id)).toHaveLength(SIGNUP_ALERTS_PER_HOUR);
    // an hour after the first ones, alerts flow again
    const later = await person();
    await notifySignup(db, later.id, new Date(t0.getTime() + 61 * 60_000));
    expect((await rows("signup")).filter((x) => x.userId === a.id)).toHaveLength(SIGNUP_ALERTS_PER_HOUR + 1);
  });
});
