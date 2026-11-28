import { and, asc, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { meeting, meetingAttendee, meetingSegment, projectMember, user } from "@/server/db/schema";
import { canCreateMapInProject } from "@/server/authz/permissions";
import { AppError } from "@/server/errors";
import { getActiveProject, getProjectRole, type ProjectRole } from "@/server/services/projects";
import { getSetting } from "@/server/services/settings";
import { getRuntime } from "@/server/runtime";
import { publish } from "./events";
import { hasAssembledAudio, removeMeetingFiles } from "./files";

export type MeetingStatus =
  | "ready" | "recording" | "uploading" | "queued" | "transcribing" | "diarizing" | "reporting" | "done" | "failed";
export type MeetingAccess = "manage" | "view";

/**
 * The only texts the final pass writes to `meeting.error` / status events (raw STT / AI errors go to the log only).
 * STT_DOWN_MESSAGE on a `queued` meeting: "대기 중 — 음성 인식 PC가 꺼져 있어요".
 */
export const STT_DOWN_MESSAGE = "음성 인식 PC가 꺼져 있어요";
export const JOB_FAILED_MESSAGE = "받아쓰기에 실패했어요";
export const REPORT_FAILED_MESSAGE = "보고서를 만들지 못했어요";
export const AUDIO_MISSING_MESSAGE = "녹음 파일을 찾을 수 없어요";
export type Meeting = typeof meeting.$inferSelect;
export type MeetingAttendee = typeof meetingAttendee.$inferSelect;
export type MeetingListItem = Omit<Meeting, "speakerMap" | "deletedAt">;
export type AttendeeInput = { userId?: string; name: string };

export type MeetingSettings = {
  maxMinutes: number;
  extendMinutes: number;
  warnBeforeMinutes: number;
  hardCapMinutes: number;
  maxConcurrent: number;
  monthlyMinutesPerUser: number;
  interimMinutes: number;
  uploadMaxMinutes: number;
  uploadMaxBytes: number;
  sttModel: "large-v3-turbo" | "large-v3";
};

const SETTING_DEFAULTS: MeetingSettings = {
  maxMinutes: 60,
  extendMinutes: 10,
  warnBeforeMinutes: 5,
  hardCapMinutes: 180,
  maxConcurrent: 3,
  monthlyMinutesPerUser: 600,
  interimMinutes: 5,
  uploadMaxMinutes: 180,
  uploadMaxBytes: 1024 * 1024 * 1024,
  sttModel: "large-v3-turbo",
};

const RANGES: Record<string, [number, number]> = {
  maxMinutes: [1, 720],
  extendMinutes: [1, 120],
  warnBeforeMinutes: [1, 60],
  hardCapMinutes: [1, 720],
  maxConcurrent: [1, 10],
  monthlyMinutesPerUser: [1, 100000],
  interimMinutes: [1, 60],
  uploadMaxMinutes: [1, 720],
  uploadMaxBytes: [1024 * 1024, 10 * 1024 * 1024 * 1024],
};

/** All `meeting.*` admin settings, each falling back to its default. */
export async function meetingSettings(db: DB): Promise<MeetingSettings> {
  const keys = Object.keys(SETTING_DEFAULTS) as (keyof MeetingSettings)[];
  const vals = await Promise.all(keys.map((k) => getSetting<unknown>(db, `meeting.${k}`, SETTING_DEFAULTS[k])));
  const out: Record<string, unknown> = {};
  keys.forEach((k, i) => {
    const v = vals[i];
    const d = SETTING_DEFAULTS[k];
    if (typeof d === "number") {
      const [lo, hi] = RANGES[k];
      out[k] = typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.min(hi, Math.max(lo, Math.round(v))) : d;
    } else out[k] = typeof v === "string" ? v : d;
  });
  if (out.sttModel !== "large-v3-turbo" && out.sttModel !== "large-v3") out.sttModel = SETTING_DEFAULTS.sttModel;
  return out as MeetingSettings;
}

async function roleOf(db: DB, u: SessionUser, projectId: string): Promise<{ role: ProjectRole | null; ok: boolean }> {
  const role = await getProjectRole(db, u.id, projectId);
  if (role) return { role, ok: true };
  // Admins see every active project even without membership.
  return { role: null, ok: u.role === "admin" && !!(await getActiveProject(db, projectId)) };
}

const accessOf = (u: SessionUser, role: ProjectRole | null): MeetingAccess =>
  canCreateMapInProject(u.role === "admin", role) ? "manage" : "view";

/** Throws NOT_FOUND for non-members and for deleted meetings. */
export async function getMeetingAccess(
  db: DB,
  u: SessionUser,
  meetingId: string,
): Promise<{ meeting: Meeting; access: MeetingAccess }> {
  const [m] = await db.select().from(meeting).where(and(eq(meeting.id, meetingId), isNull(meeting.deletedAt))).limit(1);
  if (!m) throw new AppError("NOT_FOUND", "회의를 찾을 수 없습니다");
  const { role, ok } = await roleOf(db, u, m.projectId);
  if (!ok) throw new AppError("NOT_FOUND", "회의를 찾을 수 없습니다");
  return { meeting: m, access: accessOf(u, role) };
}

async function checkAttendees(
  db: DB,
  projectId: string,
  list: AttendeeInput[],
): Promise<{ userId: string | null; name: string }[]> {
  if (!Array.isArray(list)) throw new AppError("VALIDATION", "참석자 형식이 올바르지 않습니다");
  if (list.some((a) => a?.userId !== undefined && a.userId !== null && typeof a.userId !== "string")) {
    throw new AppError("VALIDATION", "참석자 형식이 올바르지 않습니다");
  }
  const ids = list.map((a) => a?.userId).filter((x): x is string => typeof x === "string" && !!x);
  const names = new Map<string, string>();
  if (ids.length) {
    const rows = await db
      .select({ id: user.id, name: user.name })
      .from(projectMember)
      .innerJoin(user, eq(user.id, projectMember.userId))
      .where(and(eq(projectMember.projectId, projectId), inArray(projectMember.userId, ids)));
    for (const r of rows) names.set(r.id, r.name);
    if (ids.some((x) => !names.has(x))) throw new AppError("VALIDATION", "프로젝트 멤버가 아닌 참석자가 있습니다");
  }
  return list.map((a) => {
    const name = (typeof a?.name === "string" ? a.name.trim() : "") || (a?.userId ? names.get(a.userId) ?? "" : "");
    if (!name) throw new AppError("VALIDATION", "참석자 이름을 입력해 주세요");
    return { userId: a.userId || null, name: name.slice(0, 60) };
  });
}

export async function createMeeting(
  db: DB,
  u: SessionUser,
  i: { projectId: string; title: string; source: "live" | "upload"; attendees: AttendeeInput[] },
): Promise<Meeting> {
  if (typeof i.projectId !== "string" || !i.projectId) throw new AppError("VALIDATION", "잘못된 요청입니다");
  const { role, ok } = await roleOf(db, u, i.projectId);
  if (!ok) throw new AppError("FORBIDDEN", "회의를 시작할 권한이 없습니다");
  if (!canCreateMapInProject(u.role === "admin", role)) throw new AppError("FORBIDDEN", "회의를 시작할 권한이 없습니다");
  if (i.source !== "live" && i.source !== "upload") throw new AppError("VALIDATION", "잘못된 요청입니다");
  const title = typeof i.title === "string" ? i.title.trim().slice(0, 120) : "";
  if (!title) throw new AppError("VALIDATION", "회의 제목을 입력해 주세요");
  const attendees = await checkAttendees(db, i.projectId, i.attendees ?? []);
  const { maxMinutes } = await meetingSettings(db);
  return db.transaction(async (tx) => {
    const [m] = await tx
      .insert(meeting)
      .values({ projectId: i.projectId, createdBy: u.id, title, source: i.source, limitSec: maxMinutes * 60 })
      .returning();
    if (attendees.length) await tx.insert(meetingAttendee).values(attendees.map((a) => ({ ...a, meetingId: m.id })));
    return m;
  });
}

export async function listMeetings(db: DB, u: SessionUser, projectId: string): Promise<MeetingListItem[]> {
  if (typeof projectId !== "string" || !projectId) throw new AppError("VALIDATION", "잘못된 요청입니다");
  const { ok } = await roleOf(db, u, projectId);
  if (!ok) throw new AppError("NOT_FOUND", "프로젝트를 찾을 수 없습니다");
  const rows = await db
    .select()
    .from(meeting)
    .where(and(eq(meeting.projectId, projectId), isNull(meeting.deletedAt)))
    .orderBy(desc(meeting.createdAt));
  return rows.map(({ speakerMap: _s, deletedAt: _d, ...rest }) => rest);
}

export async function getMeetingDetail(db: DB, u: SessionUser, meetingId: string) {
  const { meeting: m, access } = await getMeetingAccess(db, u, meetingId);
  const attendees = await db
    .select()
    .from(meetingAttendee)
    .where(eq(meetingAttendee.meetingId, meetingId))
    .orderBy(asc(meetingAttendee.name));
  return { meeting: m, attendees, access };
}

async function requireManage(db: DB, u: SessionUser, meetingId: string): Promise<Meeting> {
  const r = await getMeetingAccess(db, u, meetingId);
  if (r.access !== "manage") throw new AppError("FORBIDDEN", "회의를 수정할 권한이 없습니다");
  return r.meeting;
}

/** Updates the title and/or replaces the attendee list (entries with an `id` keep their identity). */
export async function updateMeeting(
  db: DB,
  u: SessionUser,
  meetingId: string,
  patch: { title?: string; attendees?: (AttendeeInput & { id?: string })[] },
): Promise<void> {
  const m = await requireManage(db, u, meetingId);
  let title: string | undefined;
  if (patch.title !== undefined) {
    title = typeof patch.title === "string" ? patch.title.trim().slice(0, 120) : "";
    if (!title) throw new AppError("VALIDATION", "회의 제목을 입력해 주세요");
  }
  const checked = patch.attendees !== undefined ? await checkAttendees(db, m.projectId, patch.attendees) : null;
  if (title !== undefined) await db.update(meeting).set({ title }).where(eq(meeting.id, meetingId));
  if (checked && patch.attendees) {
    const existing = await db.select().from(meetingAttendee).where(eq(meetingAttendee.meetingId, meetingId));
    const known = new Set(existing.map((a) => a.id));
    const keep = new Set<string>();
    for (let k = 0; k < checked.length; k++) {
      const id = patch.attendees[k].id;
      if (id && known.has(id)) {
        keep.add(id);
        await db.update(meetingAttendee).set(checked[k]).where(eq(meetingAttendee.id, id));
      } else {
        await db.insert(meetingAttendee).values({ ...checked[k], meetingId });
      }
    }
    const drop = existing.filter((a) => !keep.has(a.id)).map((a) => a.id);
    if (drop.length) {
      await db.delete(meetingAttendee).where(inArray(meetingAttendee.id, drop));
      const map = Object.fromEntries(Object.entries(m.speakerMap).filter(([, v]) => !drop.includes(v)));
      await db.update(meeting).set({ speakerMap: map }).where(eq(meeting.id, meetingId));
    }
  }
}

export async function deleteMeeting(db: DB, u: SessionUser, meetingId: string): Promise<void> {
  const m = await requireManage(db, u, meetingId);
  if (m.status === "recording") throw new AppError("CONFLICT", "녹음 중인 회의는 지울 수 없어요");
  await db.update(meeting).set({ deletedAt: new Date() }).where(eq(meeting.id, meetingId));
  // a file still held open (an STT job, ffmpeg) keeps the folder: the queue's maintenance sweep retries it
  await removeMeetingFiles(meetingId).catch((e) =>
    console.warn(`[meetings] ${meetingId} files not removed yet`, (e as Error).message),
  );
}

/**
 * 「받아쓰기 요청」: queues the full pass again for a `done` or `failed` meeting (manage access). A `queued`
 * meeting (e.g. waiting for the STT PC) is only nudged. Needs the assembled audio: an assembly-failed meeting
 * keeps its state (it still takes late chunks). Live segments are kept; the final ones are replaced when the job is done.
 */
export async function requestTranscription(db: DB, u: SessionUser, meetingId: string): Promise<void> {
  const m = await requireManage(db, u, meetingId);
  if (m.status !== "queued") {
    if (m.status !== "done" && m.status !== "failed") throw new AppError("CONFLICT", "지금은 받아쓰기를 요청할 수 없어요");
    if (!(await hasAssembledAudio(meetingId))) throw new AppError("VALIDATION", AUDIO_MISSING_MESSAGE);
    const r = await db
      .update(meeting)
      .set({ status: "queued", progress: 0, error: null })
      .where(and(eq(meeting.id, meetingId), inArray(meeting.status, ["done", "failed"]), isNull(meeting.deletedAt)))
      .returning({ id: meeting.id });
    if (!r.length) throw new AppError("CONFLICT", "지금은 받아쓰기를 요청할 수 없어요");
    publish(meetingId, { type: "status", status: "queued", progress: 0, sttLive: m.sttLiveAvailable });
  }
  getRuntime().onRecordingFinished?.(meetingId);
}

/** System-side status update (workers/queue); no user check. */
export async function setStatus(
  db: DB,
  id: string,
  s: MeetingStatus,
  patch: { progress?: number; error?: string | null } = {},
): Promise<void> {
  const set: Partial<typeof meeting.$inferInsert> = { status: s };
  if (patch.progress !== undefined) set.progress = Math.max(0, Math.min(100, Math.round(patch.progress)));
  if (patch.error !== undefined) set.error = patch.error;
  await db.update(meeting).set(set).where(eq(meeting.id, id));
}

/** Replaces a meeting's final transcript atomically; a new diarization renumbers speakers, so the speaker map is cleared. */
export async function replaceFinalSegments(
  db: DB,
  meetingId: string,
  segments: { startMs: number; endMs: number; text: string; speaker?: number | null }[],
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.delete(meetingSegment).where(and(eq(meetingSegment.meetingId, meetingId), eq(meetingSegment.kind, "final")));
    if (segments.length) {
      await tx.insert(meetingSegment).values(
        segments.map((g, seq) => ({
          meetingId, kind: "final" as const, seq,
          startMs: Math.round(g.startMs), endMs: Math.round(g.endMs), text: g.text, speaker: g.speaker ?? null,
        })),
      );
    }
    await tx.update(meeting).set({ speakerMap: {} }).where(eq(meeting.id, meetingId));
  });
}

/** Many speakers may map to one attendee (over-split speakers get merged); the attendee must belong to this meeting. */
export async function setSpeakerNames(
  db: DB,
  u: SessionUser,
  meetingId: string,
  map: { speaker: number; attendeeId: string }[],
): Promise<void> {
  await requireManage(db, u, meetingId);
  if (!Array.isArray(map)) throw new AppError("VALIDATION", "잘못된 요청입니다");
  const rows = await db
    .select({ id: meetingAttendee.id })
    .from(meetingAttendee)
    .where(eq(meetingAttendee.meetingId, meetingId));
  const valid = new Set(rows.map((r) => r.id));
  const out: Record<string, string> = {};
  for (const e of map) {
    if (!Number.isInteger(e?.speaker) || e.speaker < 0 || !valid.has(e.attendeeId)) {
      throw new AppError("VALIDATION", "참석자 지정이 올바르지 않습니다");
    }
    out[String(e.speaker)] = e.attendeeId;
  }
  await db.update(meeting).set({ speakerMap: out }).where(eq(meeting.id, meetingId));
}

/** Minutes (rounded) of meetings created by `userId` in the calendar month of `now`. */
export async function monthlyMinutesUsed(db: DB, userId: string, now: Date): Promise<number> {
  const from = new Date(now.getFullYear(), now.getMonth(), 1);
  const to = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const [r] = await db
    .select({ ms: sql<number>`coalesce(sum(${meeting.durationMs}), 0)::float8` })
    .from(meeting)
    .where(and(eq(meeting.createdBy, userId), gte(meeting.createdAt, from), lt(meeting.createdAt, to)));
  return Math.round((r?.ms ?? 0) / 60000);
}
