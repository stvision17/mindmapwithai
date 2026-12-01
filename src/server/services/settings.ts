import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { appSetting } from "@/server/db/schema";

export const AI_MONTHLY_LIMIT_KEY = "ai.monthlyLimit";
export const AI_MONTHLY_LIMIT_DEFAULT = 300;

/** Monthly API credit budget in USD (0 = no budget). Lives here so usage.ts needn't import service.ts. */
export const AI_BUDGET_KEY = "ai.creditBudgetUsd";
export const AI_BUDGET_DEFAULT = 100;
/** `{ since: ISO string }` while the API account is out of credit; absent otherwise. */
export const AI_EXHAUSTED_KEY = "ai.creditExhausted";
/** Won per US dollar for showing AI costs in KRW (admin-editable integer). */
export const AI_KRW_PER_USD_KEY = "ai.krwPerUsd";
export const AI_KRW_PER_USD_DEFAULT = 1400;
export const AI_KRW_PER_USD_MIN = 500;
export const AI_KRW_PER_USD_MAX = 5000;
export const isKrwPerUsd = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= AI_KRW_PER_USD_MIN && n <= AI_KRW_PER_USD_MAX;

export async function getSetting<T>(db: DB, key: string, fallback: T): Promise<T> {
  const [row] = await db.select().from(appSetting).where(eq(appSetting.key, key)).limit(1);
  return row ? (row.value as T) : fallback;
}

/** Stores a setting; `null`/`undefined` removes it so reads fall back to the default. */
export async function setSetting(db: DB, key: string, value: unknown): Promise<void> {
  if (value === null || value === undefined) {
    await db.delete(appSetting).where(eq(appSetting.key, key));
    return;
  }
  await db.insert(appSetting).values({ key, value }).onConflictDoUpdate({ target: appSetting.key, set: { value } });
}

export const getAiMonthlyLimit = (db: DB) => getSetting<number>(db, AI_MONTHLY_LIMIT_KEY, AI_MONTHLY_LIMIT_DEFAULT);

/** The budget setting; anything but a finite number >= 0 reads as the default. */
export async function getAiBudgetUsd(db: DB): Promise<number> {
  const v = await getSetting<unknown>(db, AI_BUDGET_KEY, AI_BUDGET_DEFAULT);
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : AI_BUDGET_DEFAULT;
}

/** The KRW rate setting; anything out of range reads as the default. */
export async function getAiKrwPerUsd(db: DB): Promise<number> {
  const v = await getSetting<unknown>(db, AI_KRW_PER_USD_KEY, AI_KRW_PER_USD_DEFAULT);
  return isKrwPerUsd(v) ? v : AI_KRW_PER_USD_DEFAULT;
}
