import { and, eq, isNotNull } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { user } from "@/server/db/schema";
import { getSetting, setSetting } from "@/server/services/settings";
import { appBaseUrl, mailConfig, warnNoAppUrl } from "./config";
import { composeDigest } from "./compose";
import { digestItems } from "./recipients";
import { digestKey, enqueueMail } from "./outbox";

export const DIGEST_LAST_DATE_KEY = "mail.digest.lastDate";
/** The digest goes out from 08:00 KST; a server that was down catches up until 12:00, later the day is skipped. */
export const DIGEST_HOUR = 8;
export const DIGEST_CATCHUP_UNTIL_HOUR = 12;

const KST_OFFSET_MS = 9 * 3_600_000; // Korea has no DST

/** { date: 'YYYY-MM-DD', hour: 0–23 } of `now` in Asia/Seoul. */
export function kstClock(now: Date): { date: string; hour: number } {
  const k = new Date(now.getTime() + KST_OFFSET_MS);
  return { date: k.toISOString().slice(0, 10), hour: k.getUTCHours() };
}

/**
 * Queues today's morning digest once a day: from 08:00 to before 12:00 KST, if `mail.digest.lastDate` is not today.
 * At or after 12:00 the day is skipped (lastDate still set). One mail per user with today's items; none → no mail.
 * lastDate is written after the rows are queued — a crash in between re-runs, and the dedupe key keeps it single.
 * Returns the number of users considered for a digest (with at least one item).
 */
export async function runDigestIfDue(db: DB, now: Date = new Date()): Promise<number> {
  if (!mailConfig()) return 0;
  const { date, hour } = kstClock(now);
  if (hour < DIGEST_HOUR) return 0;
  if ((await getSetting<string | null>(db, DIGEST_LAST_DATE_KEY, null)) === date) return 0;
  if (hour >= DIGEST_CATCHUP_UNTIL_HOUR) {
    await setSetting(db, DIGEST_LAST_DATE_KEY, date);
    return 0;
  }
  const base = appBaseUrl();
  if (!base) {
    warnNoAppUrl();
    return 0;
  }
  const users = await db
    .select({ id: user.id })
    .from(user)
    .where(and(eq(user.status, "active"), eq(user.banned, false), isNotNull(user.contactEmail)));
  let n = 0;
  for (const u of users) {
    const items = await digestItems(db, u.id, date);
    if (!items.length) continue;
    // enqueueMail re-checks the address and the digest switch
    await enqueueMail(db, { kind: "digest", userId: u.id, dedupeKey: digestKey(u.id, date), ...composeDigest(base, date, items) }, now);
    n++;
  }
  await setSetting(db, DIGEST_LAST_DATE_KEY, date);
  return n;
}
