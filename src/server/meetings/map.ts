import { and, eq, isNull } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { map, meeting } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { createMap } from "@/server/services/maps";
import { publish } from "./events";

/**
 * The meeting mind map. The system actor's id lives in the leaf module system-user.ts (Next-bundled
 * modules import it from there). This module never calls editMap: map-writer.ts does, in the server.ts graph.
 */
export { MEETING_AI_USER_ID } from "./system-user";

/** Map title limit (services/maps.ts validTitle). */
const MAX_MAP_TITLE = 200;

/** "회의: <title>", whitespace collapsed like a map title, cut to the 200-character map title limit. */
export const meetingMapTitle = (title: string) =>
  `회의: ${title}`.replace(/\s+/g, " ").trim().slice(0, MAX_MAP_TITLE).trim();

/**
 * The meeting's map row (soft-deleted ones included); null when the meeting has no map or it is gone. `otherProject`:
 * the map was moved to another project than the meeting's. `meetingDeleted`: the meeting itself was deleted (an
 * adopted map outlives its meeting, so writers must check it).
 */
export async function meetingMapRow(
  db: DB,
  meetingId: string,
): Promise<{ id: string; deletedAt: Date | null; otherProject: boolean; meetingDeleted: boolean } | null> {
  const [r] = await db
    .select({ id: map.id, deletedAt: map.deletedAt, mapProject: map.projectId, meetingProject: meeting.projectId, meetingDeletedAt: meeting.deletedAt })
    .from(meeting)
    .innerJoin(map, eq(map.id, meeting.mapId))
    .where(eq(meeting.id, meetingId))
    .limit(1);
  return r ? { id: r.id, deletedAt: r.deletedAt, otherProject: r.mapProject !== r.meetingProject, meetingDeleted: !!r.meetingDeletedAt } : null;
}

/**
 * The meeting's mind map, created when it has none (callers decide when creation is allowed: the live
 * `ready → recording` transition, or the first final pass). A map the user deleted is still the meeting's map
 * (returned as is, never recreated), and so is one that was purged since (`mapLinkedAt` stays set). Created as `createdBy`, or as `fallbackUserId` (the recording user) when the
 * creator is gone or lost create rights. A concurrent call that loses the conditional UPDATE purges its own map
 * (hard delete; it was never linked or opened) and returns the winner's. Publishes a `status` event with the new mapId. Never throws: null + log.
 */
export async function ensureMeetingMap(db: DB, meetingId: string, o: { fallbackUserId?: string } = {}): Promise<string | null> {
  try {
    const [m] = await db.select().from(meeting).where(eq(meeting.id, meetingId)).limit(1);
    if (!m) return null;
    if (m.mapId) {
      const row = await meetingMapRow(db, meetingId);
      if (row) return row.id;
    }
    // a map was made once and has since been purged (mapId set null by the FK): never recreated
    if (m.mapLinkedAt) return null;
    const title = meetingMapTitle(m.title);
    const users = [...new Set([m.createdBy, o.fallbackUserId].filter((x): x is string => !!x))];
    let created: string | null = null;
    for (const userId of users) {
      try {
        created = (await createMap(db, userId, { projectId: m.projectId, title, templateKey: "blank" })).id;
        break;
      } catch (e) {
        if (e instanceof AppError && e.code === "FORBIDDEN") continue;
        throw e;
      }
    }
    if (!created) {
      console.warn(`[meetings] ${meetingId} meeting map not created: no user may create maps in the project`);
      return null;
    }
    const won = await db
      .update(meeting)
      .set({ mapId: created, mapLinkedAt: new Date() })
      .where(and(eq(meeting.id, meetingId), isNull(meeting.mapId), isNull(meeting.mapLinkedAt)))
      .returning({ id: meeting.id });
    if (!won.length) {
      // another call linked its map first: ours is purged (never left in the creator's trash), theirs is the meeting's
      await db.delete(map).where(eq(map.id, created));
      const [w] = await db.select({ mapId: meeting.mapId }).from(meeting).where(eq(meeting.id, meetingId)).limit(1);
      return w?.mapId ?? null;
    }
    const [cur] = await db.select().from(meeting).where(eq(meeting.id, meetingId)).limit(1);
    if (cur) {
      publish(meetingId, { type: "status", status: cur.status, progress: cur.progress, sttLive: cur.sttLiveAvailable, mapId: created });
    }
    return created;
  } catch (e) {
    console.error(`[meetings] ${meetingId} meeting map not created`, e);
    return null;
  }
}
