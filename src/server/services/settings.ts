import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { appSetting } from "@/server/db/schema";

export const AI_MONTHLY_LIMIT_KEY = "ai.monthlyLimit";
export const AI_MONTHLY_LIMIT_DEFAULT = 300;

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
