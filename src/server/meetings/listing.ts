import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { meeting, project, projectMember, user } from "@/server/db/schema";
import type { MapListItem } from "@/server/services/maps";
import { meetingsEnabled } from "./flag";
import type { MeetingStatus } from "./service";

export type MeetingBadge = { id: string; status: MeetingStatus };

export type MeetingOnlyRow = {
  id: string;
  title: string;
  status: MeetingStatus;
  projectId: string;
  projectName: string;
  isPersonal: boolean;
  updatedAt: Date;
};

/**
 * Adds the 🎙 badge to the maps of meetings the user can see (project member, or admin: same rule as
 * getMeetingAccess) and returns the visible meetings whose map is not in `maps` as meeting-only rows.
 */
export async function withMeetings(
  db: DB,
  userId: string,
  maps: MapListItem[],
  o: { projectId?: string } = {},
): Promise<{ maps: MapListItem[]; meetingOnly: MeetingOnlyRow[] }> {
  if (!meetingsEnabled()) return { maps, meetingOnly: [] };
  const [u] = await db.select({ role: user.role }).from(user).where(eq(user.id, userId)).limit(1);
  if (!u) return { maps, meetingOnly: [] };

  const rows = await db
    .select({
      id: meeting.id,
      title: meeting.title,
      status: meeting.status,
      mapId: meeting.mapId,
      updatedAt: meeting.updatedAt,
      projectId: project.id,
      projectName: project.name,
      isPersonal: project.isPersonal,
    })
    .from(meeting)
    .innerJoin(project, and(eq(project.id, meeting.projectId), isNull(project.deletedAt)))
    .leftJoin(projectMember, and(eq(projectMember.projectId, meeting.projectId), eq(projectMember.userId, userId)))
    .where(and(isNull(meeting.deletedAt), u.role === "admin" ? undefined : isNotNull(projectMember.role)));

  const byMap = new Map(maps.map((m) => [m.id, m]));
  const badged = new Map<string, MapListItem>();
  const meetingOnly: MeetingOnlyRow[] = [];
  for (const r of rows) {
    const m = r.mapId ? byMap.get(r.mapId) : undefined;
    if (m) badged.set(m.id, { ...m, meeting: { id: r.id, status: r.status } });
    else if (!o.projectId || r.projectId === o.projectId) {
      meetingOnly.push({ id: r.id, title: r.title, status: r.status, projectId: r.projectId, projectName: r.projectName, isPersonal: r.isPersonal, updatedAt: r.updatedAt });
    }
  }
  return { maps: maps.map((m) => badged.get(m.id) ?? m), meetingOnly };
}
