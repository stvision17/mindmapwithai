import { and, eq, isNull } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { map, meetingReport, scheduleItem } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { toKstDay } from "@/server/time";
import { isRealDay } from "@/server/services/maps";
import { getProjectRole } from "@/server/services/projects";
import { createScheduleItem, updateScheduleItem } from "@/server/services/schedule";
import { getMeetingAccess } from "./service";
import { mmss } from "./speakers";
import type { ScheduleCandidate } from "./types";

/**
 * 일정 검토 (spec 5.6): the final pass lists dated schedules; a person approves one into the project's schedule
 * (`schedule_item`), or skips it. Next routes import this module, never ai.ts; ai.ts uses only the pure functions.
 */

export type WireSchedule = {
  title: string;
  startDate: string;
  endDate?: string;
  timeText?: string;
  assignee?: string;
  line: number;
};

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const cut = (s: string, n: number) => oneLine(s).slice(0, n).trim();

/** `YYYY-MM-DD` shifted by whole years (UTC arithmetic on the calendar day). */
function shiftYears(day: string, years: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() + years);
  return d.toISOString().slice(0, 10);
}

/**
 * One part's wire schedules as candidates. `line` is 1-based within `part` (a bad line drops the item); the dates must
 * be real days inside [meetingDay − 1 year, meetingDay + 2 years] (a bad `startDate` drops the item; a bad `endDate`,
 * or one before the start, becomes the start); an assignee that is not exactly an attendee's name is cleared. A date
 * followed by a time (`2026-12-08T14:00`, `2026-12-08 14:00`: real-model answers) counts as its date part.
 */
export function cleanScheduleCandidates(
  wire: WireSchedule[],
  part: { id: string; startMs: number; text: string }[],
  o: { meetingDay: string; attendees: string[] },
): ScheduleCandidate[] {
  const min = shiftYears(o.meetingDay, -1);
  const max = shiftYears(o.meetingDay, 2);
  const inRange = (d: unknown): d is string => isRealDay(d) && d >= min && d <= max;
  const dayOf = (d: unknown) => (typeof d === "string" ? (/^(\d{4}-\d{2}-\d{2})[T ]\d{1,2}:\d{2}/.exec(d)?.[1] ?? d) : d);
  const out: ScheduleCandidate[] = [];
  for (const raw of wire) {
    const w = { ...raw, startDate: dayOf(raw.startDate) as string, endDate: dayOf(raw.endDate) as string | undefined };
    if (!Number.isInteger(w.line) || w.line < 1 || w.line > part.length) continue;
    if (!inRange(w.startDate)) continue;
    const title = cut(w.title, 120);
    if (!title) continue;
    const endDate = inRange(w.endDate) && w.endDate >= w.startDate ? w.endDate : w.startDate;
    const seg = part[w.line - 1];
    const timeText = w.timeText ? cut(w.timeText, 30) : "";
    out.push({
      id: crypto.randomUUID(),
      title,
      startDate: w.startDate,
      endDate,
      ...(timeText ? { timeText } : {}),
      ...(w.assignee && w.assignee.length <= 50 && o.attendees.includes(w.assignee) ? { assignee: w.assignee } : {}),
      quote: cut(seg.text, 200),
      atMs: seg.startMs,
      state: "open",
    });
  }
  return out;
}

/**
 * The candidates after a re-run: decided ones (approved, skipped) stay and come first; a fresh one is dropped when a
 * decided one has the same start date and the same whitespace-normalized title or the same transcript time (a
 * reworded title of the same line), or an earlier fresh one has the same date and title; kept open ones are replaced
 * by the fresh ones. Capped at `max`.
 */
export function mergeScheduleCandidates(kept: ScheduleCandidate[], fresh: ScheduleCandidate[], max = 30): ScheduleCandidate[] {
  const decided = kept.filter((c) => c.state !== "open");
  const key = (c: ScheduleCandidate) => `${c.startDate}\n${oneLine(c.title)}`;
  const seen = new Set(decided.map(key));
  const sameLine = (f: ScheduleCandidate) => decided.some((d) => d.startDate === f.startDate && d.atMs === f.atMs);
  const added: ScheduleCandidate[] = [];
  for (const f of fresh) {
    if (seen.has(key(f)) || sameLine(f)) continue;
    seen.add(key(f));
    added.push(f);
  }
  return [...decided, ...added].slice(0, max);
}

/** The meeting's date (Asia/Seoul): when it started, else when it was created. */
export const meetingDayOf = (m: { startedAt: Date | null; createdAt: Date }): string => toKstDay(m.startedAt ?? m.createdAt);

/** R6: only a project owner or editor may add to its schedule (a site admin who is not a member may not). */
export async function canAddSchedule(db: DB, userId: string, projectId: string): Promise<boolean> {
  const role = await getProjectRole(db, userId, projectId);
  return role === "owner" || role === "editor";
}

const NO_SCHEDULE_RIGHT = "이 프로젝트에 일정을 추가할 권한이 없어요";

async function requireManage(db: DB, user: SessionUser, meetingId: string) {
  const { meeting, access } = await getMeetingAccess(db, user, meetingId);
  if (access !== "manage") throw new AppError("FORBIDDEN", "회의를 수정할 권한이 없습니다");
  return meeting;
}

/** Runs `change` on the candidate under the report row lock; it returns the replacement (null = no change). */
async function withCandidate(
  db: DB,
  meetingId: string,
  candidateId: string,
  change: (c: ScheduleCandidate, tx: DB) => Promise<ScheduleCandidate | null>,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [rep] = await tx.select().from(meetingReport).where(eq(meetingReport.meetingId, meetingId)).limit(1).for("update");
    const list: ScheduleCandidate[] = rep?.schedules ?? [];
    const k = list.findIndex((c) => c.id === candidateId);
    if (k < 0) throw new AppError("NOT_FOUND", "일정을 찾을 수 없습니다");
    const next = await change(list[k], tx as unknown as DB);
    if (!next) return;
    await tx
      .update(meetingReport)
      .set({ schedules: list.map((c, i) => (i === k ? next : c)) })
      .where(eq(meetingReport.meetingId, meetingId));
  });
}

/**
 * Approves a candidate (open or skipped) into the project's schedule with the (possibly edited) title and dates:
 * one `schedule_item` (status planned, linked to the meeting map while that map is live), the candidate `approved`.
 * Two concurrent approvals create one item (the second finds it approved: CONFLICT).
 */
export async function approveSchedule(
  db: DB,
  user: SessionUser,
  meetingId: string,
  candidateId: string,
  input: { title: string; startDate: string; endDate: string },
): Promise<void> {
  const m = await requireManage(db, user, meetingId);
  if (!(await canAddSchedule(db, user.id, m.projectId))) throw new AppError("FORBIDDEN", NO_SCHEDULE_RIGHT);
  // read before the transaction: an awaited outer-db query inside it would hang under PGlite
  // a map that is deleted, or was moved to another project, is not linked (the schedule only links same-project maps)
  const [mapRow] = m.mapId
    ? await db
        .select({ id: map.id })
        .from(map)
        .where(and(eq(map.id, m.mapId), eq(map.projectId, m.projectId), isNull(map.deletedAt)))
        .limit(1)
    : [];
  const liveMapId = mapRow?.id;
  await withCandidate(db, meetingId, candidateId, async (c, tx) => {
    if (c.state === "approved") throw new AppError("CONFLICT", "이미 처리한 일정이에요");
    const memo = `회의 "${m.title}" (${mmss(c.atMs)}) — ${c.quote}${c.timeText ? ` · ${c.timeText}` : ""}`.slice(0, 2000);
    // 승인 → 승인 취소 → 승인: the first item stays on the schedule, so it is reused (with the new title and dates)
    const [old] = c.previousItemId
      ? await tx
          .select({ id: scheduleItem.id })
          .from(scheduleItem)
          .where(and(eq(scheduleItem.id, c.previousItemId), eq(scheduleItem.projectId, m.projectId)))
          .limit(1)
      : [];
    const item = old
      ? await updateScheduleItem(tx, user.id, old.id, { title: input?.title, startDate: input?.startDate, endDate: input?.endDate })
      : await createScheduleItem(tx, user.id, {
          projectId: m.projectId,
          title: input?.title,
          startDate: input?.startDate,
          endDate: input?.endDate,
          assignee: c.assignee,
          mapId: liveMapId,
          memo,
        });
    const { previousItemId: _reused, ...rest } = c;
    return {
      ...rest,
      state: "approved",
      scheduleItemId: item.id,
      approved: { title: item.title, startDate: item.startDate, endDate: item.endDate },
    };
  });
}

/** open → skipped (a skipped one stays skipped). An approved one is cancelled with cancelSchedule instead. */
export async function skipSchedule(db: DB, user: SessionUser, meetingId: string, candidateId: string): Promise<void> {
  await requireManage(db, user, meetingId);
  await withCandidate(db, meetingId, candidateId, async (c) => {
    if (c.state === "approved") throw new AppError("CONFLICT", "이미 승인한 일정이에요");
    return c.state === "skipped" ? null : { ...c, state: "skipped" };
  });
}

/** approved → skipped; the `schedule_item` stays (§5.6: cancelling an approval never deletes the schedule). */
export async function cancelSchedule(db: DB, user: SessionUser, meetingId: string, candidateId: string): Promise<void> {
  await requireManage(db, user, meetingId);
  await withCandidate(db, meetingId, candidateId, async (c) => {
    if (c.state !== "approved") throw new AppError("CONFLICT", "승인한 일정이 아니에요");
    const { scheduleItemId, approved: _shown, ...rest } = c;
    return { ...rest, state: "skipped", ...(scheduleItemId ? { previousItemId: scheduleItemId } : {}) };
  });
}
