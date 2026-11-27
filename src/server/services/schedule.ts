import { and, asc, eq, gte, isNotNull, isNull, lte, type SQL } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { map, project, projectMember, scheduleItem, user } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { toKstDay } from "@/server/time";
import { getProjectRole } from "@/server/services/projects";
import { isRealDay, listMapActivity } from "@/server/services/maps";

export type ScheduleStatus = "planned" | "in_progress" | "done";
export const SCHEDULE_STATUSES: readonly ScheduleStatus[] = ["planned", "in_progress", "done"];

export interface ScheduleInput {
  projectId: string;
  title: string;
  startDate: string;
  endDate: string;
  assignee?: string;
  status?: ScheduleStatus;
  mapId?: string;
  memo?: string;
}

export type ScheduleRaw = typeof scheduleItem.$inferSelect;
export type ScheduleRow = ScheduleRaw & { projectName: string; mapTitle: string | null };

export type CalendarEntry =
  | { kind: "schedule"; item: ScheduleRow }
  | { kind: "mapCreated" | "mapEdited"; day: string; mapId: string; title: string };

const forbidden = () => new AppError("FORBIDDEN", "일정을 고칠 권한이 없습니다");
const invalid = (m: string) => new AppError("VALIDATION", m);

const validTitle = (v: unknown) => {
  const t = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  if (!t || t.length > 200) throw invalid("제목을 1~200자로 입력하세요");
  return t;
};
const validAssignee = (v: unknown): string | null => {
  if (v == null) return null;
  if (typeof v !== "string") throw invalid("담당자가 올바르지 않습니다");
  const t = v.trim();
  if (t.length > 50) throw invalid("담당자는 50자 이내로 입력하세요");
  return t || null;
};
const validMemo = (v: unknown): string | null => {
  if (v == null) return null;
  if (typeof v !== "string" || v.length > 2000) throw invalid("메모는 2000자 이내로 입력하세요");
  return v.trim() || null;
};
const validStatus = (v: unknown): ScheduleStatus => {
  if (!SCHEDULE_STATUSES.includes(v as ScheduleStatus)) throw invalid("상태가 올바르지 않습니다");
  return v as ScheduleStatus;
};
const validDay = (v: unknown, label: string): string => {
  if (!isRealDay(v)) throw invalid(`${label}은 YYYY-MM-DD 형식이어야 합니다`);
  return v;
};
function validRange(startDate: string, endDate: string) {
  if (endDate < startDate) throw invalid("끝나는 날은 시작일과 같거나 그 이후여야 합니다");
}

/** The map must exist (not deleted) and belong to the same project. */
async function validMapId(db: DB, projectId: string, mapId: unknown): Promise<string | null> {
  if (mapId == null || mapId === "") return null;
  if (typeof mapId !== "string") throw invalid("연결할 맵이 올바르지 않습니다");
  const [m] = await db
    .select({ id: map.id })
    .from(map)
    .where(and(eq(map.id, mapId), eq(map.projectId, projectId), isNull(map.deletedAt)))
    .limit(1);
  if (!m) throw invalid("같은 프로젝트의 맵만 연결할 수 있습니다");
  return m.id;
}

async function requireEditor(db: DB, userId: string, projectId: string) {
  const role = await getProjectRole(db, userId, projectId);
  if (role !== "owner" && role !== "editor") throw forbidden();
}

/** The linked map, only while it still lives in the item's project (a moved map is never shown). */
const mapOfItem = and(eq(map.id, scheduleItem.mapId), eq(map.projectId, scheduleItem.projectId));

const rowSelect = { item: scheduleItem, projectName: project.name, mapJoined: map.id, mapTitle: map.title, mapDeleted: map.deletedAt };

function toRow(r: {
  item: ScheduleRaw;
  projectName: string;
  mapJoined: string | null;
  mapTitle: string | null;
  mapDeleted: Date | null;
}): ScheduleRow {
  // A link to a map outside the item's project (stale) is dropped entirely: no title, no href.
  const mapId = r.mapJoined ? r.item.mapId : null;
  return { ...r.item, mapId, projectName: r.projectName, mapTitle: r.mapDeleted ? null : r.mapTitle };
}

async function loadRow(db: DB, id: string): Promise<ScheduleRow | null> {
  const [r] = await db
    .select(rowSelect)
    .from(scheduleItem)
    .innerJoin(project, eq(project.id, scheduleItem.projectId))
    .leftJoin(map, mapOfItem)
    .where(eq(scheduleItem.id, id))
    .limit(1);
  return r ? toRow(r) : null;
}

export async function createScheduleItem(db: DB, userId: string, input: ScheduleInput): Promise<ScheduleRow> {
  if (typeof input?.projectId !== "string" || !input.projectId) throw invalid("프로젝트가 필요합니다");
  const title = validTitle(input.title);
  const startDate = validDay(input.startDate, "시작일");
  const endDate = validDay(input.endDate, "종료일");
  validRange(startDate, endDate);
  const assignee = validAssignee(input.assignee);
  const memo = validMemo(input.memo);
  const status = input.status === undefined ? "planned" : validStatus(input.status);
  await requireEditor(db, userId, input.projectId);
  const mapId = await validMapId(db, input.projectId, input.mapId);
  const [row] = await db
    .insert(scheduleItem)
    .values({ projectId: input.projectId, title, startDate, endDate, assignee, memo, status, mapId, createdBy: userId })
    .returning({ id: scheduleItem.id });
  return (await loadRow(db, row.id))!;
}

export type SchedulePatch = Partial<Omit<ScheduleInput, "projectId" | "mapId">> & { mapId?: string | null };

export async function updateScheduleItem(db: DB, userId: string, id: string, patch: SchedulePatch): Promise<ScheduleRow> {
  const [cur] = await db.select().from(scheduleItem).where(eq(scheduleItem.id, id)).limit(1);
  if (!cur) throw new AppError("NOT_FOUND", "일정을 찾을 수 없습니다");
  const role = await getProjectRole(db, userId, cur.projectId);
  if (!role) throw new AppError("NOT_FOUND", "일정을 찾을 수 없습니다");
  if (role === "viewer") throw forbidden();
  const set: Partial<typeof scheduleItem.$inferInsert> = {};
  if (patch.title !== undefined) set.title = validTitle(patch.title);
  if (patch.startDate !== undefined) set.startDate = validDay(patch.startDate, "시작일");
  if (patch.endDate !== undefined) set.endDate = validDay(patch.endDate, "종료일");
  if (patch.assignee !== undefined) set.assignee = validAssignee(patch.assignee);
  if (patch.memo !== undefined) set.memo = validMemo(patch.memo);
  if (patch.status !== undefined) set.status = validStatus(patch.status);
  if (patch.mapId !== undefined) set.mapId = await validMapId(db, cur.projectId, patch.mapId);
  validRange(set.startDate ?? cur.startDate, set.endDate ?? cur.endDate);
  if (Object.keys(set).length) await db.update(scheduleItem).set(set).where(eq(scheduleItem.id, id));
  return (await loadRow(db, id))!;
}

export async function deleteScheduleItem(db: DB, userId: string, id: string): Promise<void> {
  const [cur] = await db.select({ projectId: scheduleItem.projectId }).from(scheduleItem).where(eq(scheduleItem.id, id)).limit(1);
  if (!cur) throw new AppError("NOT_FOUND", "일정을 찾을 수 없습니다");
  const role = await getProjectRole(db, userId, cur.projectId);
  if (!role) throw new AppError("NOT_FOUND", "일정을 찾을 수 없습니다");
  if (role === "viewer") throw forbidden();
  await db.delete(scheduleItem).where(eq(scheduleItem.id, id));
}

/**
 * Items whose period overlaps [from, to], in projects I belong to (admins: every live project).
 * Map-only invitees are not project members, so they never see schedules.
 */
export async function listScheduleItems(
  db: DB,
  userId: string,
  q: { projectId?: string; from: string; to: string; status?: ScheduleStatus },
): Promise<ScheduleRow[]> {
  const from = validDay(q?.from, "조회 시작일");
  const to = validDay(q?.to, "조회 종료일");
  if (to < from) throw invalid("조회 기간이 올바르지 않습니다");
  if (q.status !== undefined) validStatus(q.status);
  const [u] = await db.select({ role: user.role, status: user.status, banned: user.banned }).from(user).where(eq(user.id, userId)).limit(1);
  if (!u || u.status !== "active" || u.banned) return [];
  const conds: (SQL | undefined)[] = [isNull(project.deletedAt), lte(scheduleItem.startDate, to), gte(scheduleItem.endDate, from)];
  if (u.role !== "admin") conds.push(isNotNull(projectMember.role));
  if (q.projectId) conds.push(eq(scheduleItem.projectId, q.projectId));
  if (q.status) conds.push(eq(scheduleItem.status, q.status));
  const rows = await db
    .select(rowSelect)
    .from(scheduleItem)
    .innerJoin(project, eq(project.id, scheduleItem.projectId))
    .leftJoin(projectMember, and(eq(projectMember.projectId, scheduleItem.projectId), eq(projectMember.userId, userId)))
    .leftJoin(map, mapOfItem)
    .where(and(...conds))
    .orderBy(asc(scheduleItem.startDate), asc(scheduleItem.endDate), asc(scheduleItem.createdAt), asc(scheduleItem.id));
  return rows.map(toRow);
}

export async function getCalendarEntries(
  db: DB,
  userId: string,
  q: { from: string; to: string; includeMapActivity: boolean; projectId?: string },
): Promise<CalendarEntry[]> {
  const items = await listScheduleItems(db, userId, { from: q.from, to: q.to, projectId: q.projectId });
  const out: CalendarEntry[] = items.map((item) => ({ kind: "schedule", item }));
  if (q.includeMapActivity) {
    let acts = await listMapActivity(db, userId, { from: q.from, to: q.to });
    if (q.projectId) {
      const inProject = await db.select({ id: map.id }).from(map).where(eq(map.projectId, q.projectId));
      const ids = new Set(inProject.map((m) => m.id));
      acts = acts.filter((a) => ids.has(a.mapId));
    }
    for (const a of acts) {
      out.push({ kind: a.kind === "created" ? "mapCreated" : "mapEdited", day: a.day, mapId: a.mapId, title: a.title });
    }
  }
  return out;
}

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Not-done items that are running or start within `days` days from today (KST), by start date. */
export async function listUpcoming(db: DB, userId: string, days = 14): Promise<ScheduleRow[]> {
  const today = toKstDay(new Date());
  const rows = await listScheduleItems(db, userId, { from: today, to: addDays(today, days) });
  return rows.filter((r) => r.status !== "done");
}

