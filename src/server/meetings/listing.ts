import { and, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DB } from "@/server/db/client";
import { map, mapMember, meeting, project, projectMember, user } from "@/server/db/schema";
import type { MapListItem } from "@/server/services/maps";
import { meetingsEnabled } from "./flag";
import type { MeetingStatus } from "./service";
import type { Runtime } from "@/server/runtime";
import type { SessionUser } from "@/server/auth/session";

export type MeetingBadge = { id: string; status: MeetingStatus };

export type MeetingOnlyRow = {
  id: string;
  title: string;
  status: MeetingStatus;
  /** for StatusBadge: a `ready` upload meeting reads 「파일을 올려 주세요」, not 「녹음 전」 */
  source: "live" | "upload";
  projectId: string;
  projectName: string;
  isPersonal: boolean;
  updatedAt: Date;
};

/**
 * Adds the 🎙 badge to the maps of meetings the user can see (project member, or admin: same rule as
 * getMeetingAccess). A visible meeting whose map is missing, in the trash or not visible to the user (listMaps rules)
 * becomes a meeting-only row (D1); one whose map is visible but filtered out of `maps` adds nothing.
 */
export async function withMeetings(
  db: DB,
  userId: string,
  maps: MapListItem[],
  o: { projectId?: string } = {},
): Promise<{ maps: MapListItem[]; meetingOnly: MeetingOnlyRow[] }> {
  if (!meetingsEnabled()) return { maps, meetingOnly: [] };
  const [u] = await db.select({ role: user.role, status: user.status, banned: user.banned }).from(user).where(eq(user.id, userId)).limit(1);
  // same gate as listMaps: unknown, pending or banned users get nothing
  if (!u || u.status !== "active" || u.banned) return { maps, meetingOnly: [] };
  const isAdmin = u.role === "admin";
  const mapProject = alias(project, "map_project");
  const mapProjectMember = alias(projectMember, "map_project_member");

  const rows = await db
    .select({
      id: meeting.id,
      title: meeting.title,
      status: meeting.status,
      source: meeting.source,
      mapId: meeting.mapId,
      updatedAt: meeting.updatedAt,
      projectId: project.id,
      projectName: project.name,
      isPersonal: project.isPersonal,
      // the meeting's map as this viewer sees it (listMaps visibility), whatever filter `maps` was built with
      mapAlive: map.id,
      mapProjectAlive: mapProject.id,
      mapProjectRole: mapProjectMember.role,
      mapRole: mapMember.role,
    })
    .from(meeting)
    .innerJoin(project, and(eq(project.id, meeting.projectId), isNull(project.deletedAt)))
    .leftJoin(projectMember, and(eq(projectMember.projectId, meeting.projectId), eq(projectMember.userId, userId)))
    .leftJoin(map, and(eq(map.id, meeting.mapId), isNull(map.deletedAt)))
    .leftJoin(mapProject, and(eq(mapProject.id, map.projectId), isNull(mapProject.deletedAt)))
    .leftJoin(mapProjectMember, and(eq(mapProjectMember.projectId, map.projectId), eq(mapProjectMember.userId, userId)))
    .leftJoin(mapMember, and(eq(mapMember.mapId, map.id), eq(mapMember.userId, userId)))
    .where(and(isNull(meeting.deletedAt), isAdmin ? undefined : isNotNull(projectMember.role)))
    .orderBy(desc(meeting.updatedAt), desc(meeting.id));

  const byMap = new Map(maps.map((m) => [m.id, m]));
  const badged = new Map<string, MapListItem>();
  const meetingOnly: MeetingOnlyRow[] = [];
  for (const r of rows) {
    const m = r.mapId ? byMap.get(r.mapId) : undefined;
    const mapVisible = !!r.mapAlive && !!r.mapProjectAlive && (isAdmin || r.mapProjectRole !== null || r.mapRole !== null);
    if (m) {
      if (!badged.has(m.id)) badged.set(m.id, { ...m, meeting: { id: r.id, status: r.status } });
    } else if (!mapVisible && (!o.projectId || r.projectId === o.projectId)) {
      meetingOnly.push({ id: r.id, title: r.title, status: r.status, source: r.source, projectId: r.projectId, projectName: r.projectName, isPersonal: r.isPersonal, updatedAt: r.updatedAt });
    }
  }
  return { maps: maps.map((m) => badged.get(m.id) ?? m), meetingOnly };
}

/**
 * What PendingUploads needs to name this browser's unsent recordings: the live meetings of these projects the user
 * may see (member, or admin), in one query, with the device bit of a recording one (a resend would take over that
 * recording, so it is left out of the banner).
 */
export async function pendingUploadMeetings(
  rt: Runtime,
  me: SessionUser,
  projectIds: string[],
): Promise<{ id: string; title: string; status: MeetingStatus; deviceConnected?: boolean }[]> {
  if (!meetingsEnabled() || !projectIds.length) return [];
  const rows = await rt.db
    .select({ m: meeting })
    .from(meeting)
    .innerJoin(project, and(eq(project.id, meeting.projectId), isNull(project.deletedAt)))
    .leftJoin(projectMember, and(eq(projectMember.projectId, meeting.projectId), eq(projectMember.userId, me.id)))
    .where(and(inArray(meeting.projectId, projectIds), isNull(meeting.deletedAt), me.role === "admin" ? undefined : isNotNull(projectMember.role)));
  return rows.map(({ m }) => {
    if (m.status !== "recording") return { id: m.id, title: m.title, status: m.status };
    const e = rt.meetingAudio?.statusEvent(m);
    return { id: m.id, title: m.title, status: m.status, deviceConnected: e?.type === "status" ? e.deviceConnected : undefined };
  });
}
