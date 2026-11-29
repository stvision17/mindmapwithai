import { createHash, randomBytes } from "node:crypto";
import { and, asc, eq, gte, isNull, lt, lte, or } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { calendarFeed, map, project, projectMember, scheduleItem, user } from "@/server/db/schema";
import { addDays, type IcsEvent } from "@/lib/ics";

const PREFIX = "smm_cal_";
/** "smm_cal_" + 32 bytes base64url (43 chars). */
export const FEED_TOKEN_LEN = PREFIX.length + 43;
const TOUCH_INTERVAL_MS = 60_000;
/** Feed window around today (Asia/Seoul): items ending on/after today-183, starting on/before today+731. */
const PAST_DAYS = 183;
const FUTURE_DAYS = 731;

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export const isFeedTokenShape = (token: unknown): token is string =>
  typeof token === "string" && token.startsWith(PREFIX) && token.length === FEED_TOKEN_LEN;

/** One feed per user: issuing again replaces the row, so the old URL dies at once. Returned once. */
export async function issueFeed(db: DB, userId: string): Promise<{ token: string }> {
  const token = `${PREFIX}${randomBytes(32).toString("base64url")}`;
  const now = new Date();
  await db
    .insert(calendarFeed)
    .values({ userId, tokenHash: hashToken(token), createdAt: now })
    .onConflictDoUpdate({
      target: calendarFeed.userId,
      set: { tokenHash: hashToken(token), createdAt: now, lastUsedAt: null },
    });
  return { token };
}

export async function revokeFeed(db: DB, userId: string): Promise<void> {
  await db.delete(calendarFeed).where(eq(calendarFeed.userId, userId));
}

export async function feedStatus(db: DB, userId: string): Promise<{ createdAt: Date; lastUsedAt: Date | null } | null> {
  const [row] = await db
    .select({ createdAt: calendarFeed.createdAt, lastUsedAt: calendarFeed.lastUsedAt })
    .from(calendarFeed)
    .where(eq(calendarFeed.userId, userId))
    .limit(1);
  return row ?? null;
}

/** Looked up by hash on every call (no cache) so revocation and bans take effect at once. */
export async function resolveFeed(db: DB, token: string): Promise<{ userId: string } | null> {
  if (!isFeedTokenShape(token)) return null;
  const [row] = await db
    .select({
      userId: calendarFeed.userId,
      lastUsedAt: calendarFeed.lastUsedAt,
      status: user.status,
      banned: user.banned,
      mustChangePassword: user.mustChangePassword,
    })
    .from(calendarFeed)
    .innerJoin(user, eq(user.id, calendarFeed.userId))
    .where(eq(calendarFeed.tokenHash, hashToken(token)))
    .limit(1);
  if (!row || row.status !== "active" || row.banned || row.mustChangePassword) return null;
  const cutoff = new Date(Date.now() - TOUCH_INTERVAL_MS);
  if (!row.lastUsedAt || row.lastUsedAt < cutoff) {
    await db
      .update(calendarFeed)
      .set({ lastUsedAt: new Date() })
      .where(
        and(
          eq(calendarFeed.userId, row.userId),
          or(isNull(calendarFeed.lastUsedAt), lt(calendarFeed.lastUsedAt, cutoff)),
        ),
      );
  }
  return { userId: row.userId };
}

const STATUS_LABEL = { planned: "예정", in_progress: "진행 중", done: "완료" } as const;

/**
 * Schedule items of the projects the user is a member of (project_member row; admins get no
 * extra projects), project not deleted, inside the window. The memo is never included: the
 * feed is copied to outside calendars.
 */
export async function feedEvents(
  db: DB,
  userId: string,
  today: string,
  appUrl: string = process.env.APP_URL ?? "",
): Promise<IcsEvent[]> {
  const base = appUrl.replace(/\/+$/, "");
  const rows = await db
    .select({
      id: scheduleItem.id,
      title: scheduleItem.title,
      startDate: scheduleItem.startDate,
      endDate: scheduleItem.endDate,
      assignee: scheduleItem.assignee,
      status: scheduleItem.status,
      mapId: map.id, // null unless the map is still in the item's project
      mapDeletedAt: map.deletedAt,
      createdAt: scheduleItem.createdAt,
      projectName: project.name,
    })
    .from(scheduleItem)
    .innerJoin(project, eq(project.id, scheduleItem.projectId))
    .innerJoin(projectMember, and(eq(projectMember.projectId, project.id), eq(projectMember.userId, userId)))
    // The linked map only while it still lives in the item's project (same rule as schedule.ts).
    .leftJoin(map, and(eq(map.id, scheduleItem.mapId), eq(map.projectId, scheduleItem.projectId)))
    .where(
      and(
        isNull(project.deletedAt),
        gte(scheduleItem.endDate, addDays(today, -PAST_DAYS)),
        lte(scheduleItem.startDate, addDays(today, FUTURE_DAYS)),
      ),
    )
    .orderBy(asc(scheduleItem.startDate), asc(scheduleItem.createdAt));

  return rows.map((r) => {
    const desc = [`상태: ${STATUS_LABEL[r.status]}`];
    if (r.assignee) desc.push(`담당: ${r.assignee}`);
    if (r.mapId && !r.mapDeletedAt) desc.push(`맵: ${base}/maps/${r.mapId}`);
    return {
      uid: `${r.id}@stvision-mindmap`,
      dtstamp: r.createdAt,
      start: r.startDate,
      endExclusive: addDays(r.endDate, 1),
      summary: `${r.status === "done" ? "✓ " : ""}[${r.projectName}] ${r.title}`,
      description: desc.join("\n"),
    };
  });
}
