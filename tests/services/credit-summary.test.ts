import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import type { DB } from "@/server/db/client";
import { aiCallLog, aiUsage, appSetting } from "@/server/db/schema";
import { createAuth, type Auth } from "@/server/auth/auth";
import { createActiveUser } from "@/server/services/accounts";
import { AI_BUDGET_KEY, AI_EXHAUSTED_KEY, AI_KRW_PER_USD_KEY, AI_MONTHLY_LIMIT_KEY, setSetting } from "@/server/services/settings";
import { checkAndRecordUsage, creditSummary, logAiCall, monthlyAiReport } from "@/server/ai/usage";
import { creditBar, creditState, monthLabel, won, wonSign } from "@/lib/aiCredit";
import { GET as creditGET } from "@/app/api/ai/credit/route";
import { createTestDb } from "../helpers/testDb";

let db: DB;
let auth: Auth;
let aId: string;
let bId: string;

/** 2026-12-10 12:00 KST */
const NOW = new Date("2026-12-10T03:00:00Z");

async function log(userId: string | null, costUsd: number, at: Date, via: "api" | "cli" = "api", feature = "expand") {
  await db.insert(aiCallLog).values({ userId, feature, model: "claude-haiku-5-5", via, costUsdEstimate: costUsd, createdAt: at });
}

beforeAll(async () => {
  db = await createTestDb();
  auth = createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:9194" });
  aId = (await createActiveUser(db, auth, { username: "cr_a", password: "password-1234", nickname: "가" })).userId;
  bId = (await createActiveUser(db, auth, { username: "cr_b", password: "password-1234", nickname: "나" })).userId;
  globalThis.__mindmapRuntime = { events: new EventEmitter(), collab: null, db };
  globalThis.__mindmapAuth = auth;
});

beforeEach(async () => {
  await db.delete(aiCallLog);
  await db.delete(aiUsage);
  await db.delete(appSetting);
});

describe("creditSummary", () => {
  it("a user with no calls sees 0 and the default budget, rate and limit (focus 1)", async () => {
    await log(bId, 2, NOW);
    const s = await creditSummary(db, aId, NOW);
    expect(s).toEqual({
      month: "2026-12",
      rate: 1400,
      budgetUsd: 100,
      totalUsd: 2,
      mineUsd: 0,
      budgetKrw: 140_000,
      totalKrw: 2800,
      mineKrw: 0,
      exhausted: false,
      used: 0,
      limit: 300,
    });
  });

  it("total is every API call this month (system calls too) and matches the admin report; mine is only mine", async () => {
    await log(aId, 1.25, NOW);
    await log(bId, 0.5, NOW);
    await log(null, 0.001, NOW, "api", "recheck");
    const s = await creditSummary(db, aId, NOW);
    expect(s.totalUsd).toBeCloseTo(1.751, 10);
    expect(s.totalUsd).toBeCloseTo((await monthlyAiReport(db, NOW)).totalCostUsd, 10);
    expect(s.mineUsd).toBeCloseTo(1.25, 10);
    expect(s.mineKrw).toBe(1750);
    expect(s.totalKrw).toBe(Math.round(1.751 * 1400));
    expect((await creditSummary(db, bId, NOW)).mineUsd).toBeCloseTo(0.5, 10);
  });

  it("CLI-fallback calls cost no API credit but count in the request count (focus 2)", async () => {
    await checkAndRecordUsage(db, aId, NOW);
    await logAiCall(db, {
      userId: aId,
      feature: "expand",
      via: "cli",
      requestedModel: "claude-opus-5-5",
      usage: { model: "claude-opus-5-5", inputTokens: 100_000, outputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    // logAiCall stamps now(); ask about the current month so it is inside the range
    const s = await creditSummary(db, aId);
    expect(s.mineUsd).toBe(0);
    expect(s.totalUsd).toBe(0);
    const sNow = await creditSummary(db, aId, NOW);
    expect(sNow.used).toBe(1);
  });

  it("month boundary is KST: 00:30 KST on the 1st is the new month, 23:59 KST on the 30th is not (focus 4)", async () => {
    await log(aId, 3, new Date("2026-11-30T15:30:00Z")); // 2026-12-01 00:30 KST
    await log(aId, 7, new Date("2026-11-30T14:59:00Z")); // 2026-11-30 23:59 KST
    await log(aId, 11, new Date("2026-12-31T15:00:00Z")); // 2027-01-01 00:00 KST
    const dec = await creditSummary(db, aId, new Date("2026-11-30T15:30:00Z"));
    expect(dec.month).toBe("2026-12");
    expect(dec.mineUsd).toBe(3);
    const nov = await creditSummary(db, aId, new Date("2026-11-30T14:59:00Z"));
    expect(nov.month).toBe("2026-11");
    expect(nov.mineUsd).toBe(7);
  });

  it("uses the admin rate, budget and limit; a broken stored value falls back to the default", async () => {
    await log(aId, 1, NOW);
    await setSetting(db, AI_KRW_PER_USD_KEY, 1300);
    await setSetting(db, AI_BUDGET_KEY, 50);
    await setSetting(db, AI_MONTHLY_LIMIT_KEY, 20);
    let s = await creditSummary(db, aId, NOW);
    expect([s.rate, s.budgetKrw, s.mineKrw, s.limit]).toEqual([1300, 65_000, 1300, 20]);
    await setSetting(db, AI_KRW_PER_USD_KEY, 99_999);
    await setSetting(db, AI_BUDGET_KEY, "lots");
    s = await creditSummary(db, aId, NOW);
    expect([s.rate, s.budgetUsd]).toEqual([1400, 100]);
  });

  it("budget 0 and exhausted give finite numbers (focus 5)", async () => {
    await setSetting(db, AI_BUDGET_KEY, 0);
    await setSetting(db, AI_EXHAUSTED_KEY, { since: NOW.toISOString() });
    await log(aId, 4, NOW);
    const s = await creditSummary(db, aId, NOW);
    expect(s.budgetKrw).toBe(0);
    expect(s.exhausted).toBe(true);
    for (const v of [s.budgetUsd, s.totalUsd, s.mineUsd, s.budgetKrw, s.totalKrw, s.mineKrw]) expect(Number.isFinite(v)).toBe(true);
    expect(creditState(s)).toEqual({ percent: null, tone: "danger", spent: true });
  });
});

describe("creditBar", () => {
  it("splits the budget into 내 / others / 남음, labels floored and 전체 + 남음 = 100", () => {
    const b = creditBar({ budgetUsd: 100, totalUsd: 42.7, mineUsd: 12.3 })!;
    expect(b).toMatchObject({ mine: 12, total: 42, left: 58 });
    expect(b.mineWidth).toBeCloseTo(12.3, 6);
    expect(b.othersWidth).toBeCloseTo(30.4, 6);
  });
  it("caps at 100%, keeps 내 within 전체, and is null without a budget", () => {
    expect(creditBar({ budgetUsd: 100, totalUsd: 250, mineUsd: 300 })).toMatchObject({ mineWidth: 100, othersWidth: 0, total: 250, left: 0 });
    expect(creditBar({ budgetUsd: 0, totalUsd: 5, mineUsd: 1 })).toBeNull();
    expect(creditBar({ budgetUsd: NaN, totalUsd: 5, mineUsd: 1 })).toBeNull();
  });
});

describe("creditState", () => {
  const st = (budgetUsd: number, totalUsd: number, exhausted = false) => creditState({ budgetUsd, totalUsd, exhausted });
  it("tones at 80% and 100%", () => {
    expect(st(100, 0)).toEqual({ percent: 0, tone: "normal", spent: false });
    expect(st(100, 79.4)).toEqual({ percent: 79, tone: "normal", spent: false });
    expect(st(100, 80)).toEqual({ percent: 80, tone: "warning", spent: false });
    expect(st(100, 100)).toEqual({ percent: 100, tone: "danger", spent: true });
    expect(st(100, 250)).toEqual({ percent: 250, tone: "danger", spent: true });
  });
  it("percent is floored: 99.5–99.9% reads 99, never 100 before the budget is spent", () => {
    expect(st(100, 99.5)).toEqual({ percent: 99, tone: "warning", spent: false });
    expect(st(100, 99.9)).toEqual({ percent: 99, tone: "warning", spent: false });
    expect(st(100, 79.6)).toEqual({ percent: 79, tone: "normal", spent: false });
    // float noise: 0.29 * 100 = 28.999999999999996 still reads 29
    expect(st(1, 0.29).percent).toBe(29);
    expect(st(100, 104.7).percent).toBe(104);
  });
  it("budget 0: no percent, never NaN/Infinity; exhausted is danger whatever the ratio", () => {
    expect(st(0, 0)).toEqual({ percent: null, tone: "normal", spent: false });
    expect(st(0, 5)).toEqual({ percent: null, tone: "normal", spent: false });
    expect(st(100, 1, true)).toEqual({ percent: 1, tone: "danger", spent: true });
    expect(st(Number.NaN, Number.NaN)).toEqual({ percent: null, tone: "normal", spent: false });
  });
  it("formats", () => {
    expect(won(140000)).toBe("140,000원");
    expect(wonSign(2800)).toBe("₩2,800");
    expect(won(Number.NaN)).toBe("0원");
    expect(monthLabel("2026-12")).toBe("2026년 12월");
    expect(monthLabel("2027-01")).toBe("2027년 1월");
  });
});

describe("GET /api/ai/credit", () => {
  const signIn = (username: string) => auth.api.signInUsername({ body: { username, password: "password-1234" }, asResponse: true });
  const cookieOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const get = (cookie?: string) =>
    creditGET(new Request("http://localhost:9194/api/ai/credit", { headers: cookie ? { cookie } : {} }));

  it("401 without a session", async () => {
    expect((await get()).status).toBe(401);
  });

  it("each user gets the shared total and only their own figure", async () => {
    await log(aId, 1, new Date());
    await log(bId, 2, new Date());
    const a = await (await get(cookieOf(await signIn("cr_a")))).json();
    const b = await (await get(cookieOf(await signIn("cr_b")))).json();
    expect([a.totalUsd, a.mineUsd]).toEqual([3, 1]);
    expect([b.totalUsd, b.mineUsd]).toEqual([3, 2]);
    // no per-user breakdown leaks
    expect(Object.keys(a).sort()).toEqual(
      ["budgetKrw", "budgetUsd", "exhausted", "limit", "mineKrw", "mineUsd", "month", "rate", "totalKrw", "totalUsd", "used"].sort(),
    );
  });
});
