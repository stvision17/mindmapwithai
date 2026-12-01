import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { aiCallLog, aiUsage, user } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { AI_EXHAUSTED_KEY, getAiBudgetUsd, getAiKrwPerUsd, getAiMonthlyLimit, getSetting } from "@/server/services/settings";
import type { CreditSummary } from "@/lib/aiCredit";
import type { AiUsage } from "./client";

/**
 * USD per million tokens (claude-api skill model table, cached 2026-11-03; cache reads per
 * shared/model-migration.md and shared/prompt-caching.md; cache writes are the 5-minute
 * TTL rate, 1.25x input). Haiku 5.5 is priced at its <=100K-token-prompt rate; prompts are
 * capped far below that (MAX_OUTLINE_CHARS).
 */
export const PRICES: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};

/** USD per web search (claude-api skill: web search is $10 per 1,000 searches, plus tokens). */
export const WEB_SEARCH_USD = 10 / 1000;

/** Models an administrator may pick per feature (also the CLI's model allowlist). */
export const SELECTABLE_MODELS = Object.keys(PRICES);
export const isSelectableModel = (m: unknown): m is string => typeof m === "string" && m in PRICES;

type Tokens = Omit<AiUsage, "model">;

/**
 * Estimated cost of one call: tokens plus web searches. A served model missing from the
 * table (e.g. a refusal fallback) is priced as `fallbackModel`.
 */
export function estimateCostUsd(model: string, t: Tokens, fallbackModel?: string): number {
  const p = PRICES[model] ?? (fallbackModel ? PRICES[fallbackModel] : undefined) ?? PRICES["claude-opus-5-5"];
  const tokens = (t.inputTokens * p.input + t.outputTokens * p.output + t.cacheReadTokens * p.cacheRead + t.cacheWriteTokens * p.cacheWrite) / 1e6;
  return tokens + (t.webSearches ?? 0) * WEB_SEARCH_USD;
}

const kstMonthFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit" });

/** 'YYYY-MM' of the instant in Asia/Seoul. */
export function kstMonth(d: Date): string {
  const parts = kstMonthFmt.formatToParts(d);
  const y = parts.find((p) => p.type === "year")!.value;
  const m = parts.find((p) => p.type === "month")!.value;
  return `${y}-${m}`;
}

/** UTC instants bounding the KST month that contains `d`. */
export function kstMonthRange(d: Date): { start: Date; end: Date } {
  const [y, m] = kstMonth(d).split("-").map(Number);
  // KST is UTC+9 with no DST: the month starts at 00:00 KST = 15:00 UTC the previous day.
  return { start: new Date(Date.UTC(y, m - 1, 1) - 9 * 3600_000), end: new Date(Date.UTC(y, m, 1) - 9 * 3600_000) };
}

/** Counts one AI request against the user's monthly (KST) limit; throws AI_LIMIT when it is used up. */
export async function checkAndRecordUsage(db: DB, userId: string, now = new Date()): Promise<{ used: number; limit: number }> {
  const limit = await getAiMonthlyLimit(db);
  const month = kstMonth(now);
  // A single conditional upsert, so two concurrent requests can't both slip past the limit.
  const rows = await db
    .insert(aiUsage)
    .values({ userId, month, count: 1 })
    .onConflictDoUpdate({
      target: [aiUsage.userId, aiUsage.month],
      set: { count: sql`${aiUsage.count} + 1` },
      setWhere: sql`${aiUsage.count} < ${limit}`,
    })
    .returning({ count: aiUsage.count });
  if (!rows.length || limit <= 0 || rows[0].count > limit) {
    if (rows.length) await refundUsage(db, userId, now);
    throw new AppError("AI_LIMIT", `이번 달 AI 사용 한도(${limit}회)를 모두 썼어요`);
  }
  return { used: rows[0].count, limit };
}

/** Gives back one counted request (the call failed before producing a result). */
export async function refundUsage(db: DB, userId: string, now = new Date()): Promise<void> {
  await db
    .update(aiUsage)
    .set({ count: sql`greatest(${aiUsage.count} - 1, 0)` })
    .where(and(eq(aiUsage.userId, userId), eq(aiUsage.month, kstMonth(now))));
}

export async function logAiCall(
  db: DB,
  e: { userId: string | null; feature: string; via: "api" | "cli"; requestedModel: string; usage: AiUsage },
): Promise<void> {
  const { model, webSearches = 0, ...tokens } = e.usage;
  await db.insert(aiCallLog).values({
    userId: e.userId,
    feature: e.feature,
    model,
    ...tokens,
    webSearches,
    via: e.via,
    costUsdEstimate: estimateCostUsd(model, { ...tokens, webSearches }, e.requestedModel),
  });
}

export type AiReport = {
  month: string;
  /** API calls only: CLI calls don't draw on the API credit. */
  totalCostUsd: number;
  apiCalls: number;
  cliCalls: number;
  /** Web searches billed this month (included in the costs at WEB_SEARCH_USD each). */
  webSearches: number;
  byUser: { userId: string | null; nickname: string | null; username: string | null; calls: number; cliCalls: number; webSearches: number; costUsd: number }[];
  byFeature: { feature: string; calls: number; cliCalls: number; webSearches: number; costUsd: number }[];
};

export async function monthlyAiReport(db: DB, now = new Date()): Promise<AiReport> {
  const { start, end } = kstMonthRange(now);
  const inMonth = and(gte(aiCallLog.createdAt, start), lt(aiCallLog.createdAt, end));
  const apiCost = sql<number>`coalesce(sum(case when ${aiCallLog.via} = 'api' then ${aiCallLog.costUsdEstimate} else 0 end), 0)`.mapWith(Number);
  const apiCount = sql<number>`count(*) filter (where ${aiCallLog.via} = 'api')`.mapWith(Number);
  const cliCount = sql<number>`count(*) filter (where ${aiCallLog.via} = 'cli')`.mapWith(Number);
  const searchCount = sql<number>`coalesce(sum(${aiCallLog.webSearches}), 0)`.mapWith(Number);

  const byUser = await db
    .select({ userId: aiCallLog.userId, nickname: user.name, username: user.username, calls: apiCount, cliCalls: cliCount, webSearches: searchCount, costUsd: apiCost })
    .from(aiCallLog)
    .leftJoin(user, eq(user.id, aiCallLog.userId))
    .where(inMonth)
    .groupBy(aiCallLog.userId, user.name, user.username)
    .orderBy(desc(apiCost));
  const byFeature = await db
    .select({ feature: aiCallLog.feature, calls: apiCount, cliCalls: cliCount, webSearches: searchCount, costUsd: apiCost })
    .from(aiCallLog)
    .where(inMonth)
    .groupBy(aiCallLog.feature)
    .orderBy(desc(apiCost));

  return {
    month: kstMonth(now),
    totalCostUsd: byFeature.reduce((s, r) => s + r.costUsd, 0),
    apiCalls: byFeature.reduce((s, r) => s + r.calls, 0),
    cliCalls: byFeature.reduce((s, r) => s + r.cliCalls, 0),
    webSearches: byFeature.reduce((s, r) => s + r.webSearches, 0),
    byUser,
    byFeature,
  };
}

/**
 * This month's (KST) credit picture for one user: the budget, everyone's API cost (the same
 * total as `monthlyAiReport`, system calls included) and the caller's own API cost, in USD and
 * in won at the admin's rate, plus the caller's request count. CLI calls cost no API credit, so
 * they count only in `used`. Reveals totals and the caller's own figures, never another user's.
 */
export async function creditSummary(db: DB, userId: string, now = new Date()): Promise<CreditSummary> {
  const { start, end } = kstMonthRange(now);
  const month = kstMonth(now);
  const api = sql`${aiCallLog.via} = 'api'`;
  const [costs] = await db
    .select({
      totalUsd: sql<number>`coalesce(sum(${aiCallLog.costUsdEstimate}) filter (where ${api}), 0)`.mapWith(Number),
      mineUsd: sql<number>`coalesce(sum(${aiCallLog.costUsdEstimate}) filter (where ${api} and ${aiCallLog.userId} = ${userId}), 0)`.mapWith(Number),
    })
    .from(aiCallLog)
    .where(and(gte(aiCallLog.createdAt, start), lt(aiCallLog.createdAt, end)));
  const [usage] = await db
    .select({ count: aiUsage.count })
    .from(aiUsage)
    .where(and(eq(aiUsage.userId, userId), eq(aiUsage.month, month)))
    .limit(1);
  const [budgetUsd, rate, limit, exhausted] = await Promise.all([
    getAiBudgetUsd(db),
    getAiKrwPerUsd(db),
    getAiMonthlyLimit(db),
    getSetting<unknown>(db, AI_EXHAUSTED_KEY, null),
  ]);
  const totalUsd = costs?.totalUsd ?? 0;
  const mineUsd = costs?.mineUsd ?? 0;
  const krw = (usd: number) => Math.round(usd * rate);
  return {
    month,
    rate,
    budgetUsd,
    totalUsd,
    mineUsd,
    budgetKrw: krw(budgetUsd),
    totalKrw: krw(totalUsd),
    mineKrw: krw(mineUsd),
    exhausted: !!exhausted,
    used: usage?.count ?? 0,
    limit,
  };
}
