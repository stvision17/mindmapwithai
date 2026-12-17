import { ADOPT_TAKEN, checkAdoptable } from "./adopt";
import { listFiles, removeFilesWhere } from "@/server/storage/files";
import { extensionFlags } from "@/extensions/flags";
import { and, asc, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { mapView, meeting, meetingAttendee, meetingReport, meetingSegment, project, projectMember, user } from "@/server/db/schema";
import { toKstDay } from "@/server/time";
import { can, canCreateMapInProject, getMapAccess } from "@/server/authz/permissions";
import { AppError } from "@/server/errors";
import { requireFeature } from "@/server/authz/features";
import { getActiveProject, getProjectRole, type ProjectRole } from "@/server/services/projects";
import { getSetting, setSetting } from "@/server/services/settings";
import { softDeleteMap } from "@/server/services/maps";
import { getRuntime } from "@/server/runtime";
import { publish, type SegmentDto } from "./events";
import { meetingMapRow } from "./map";
import { hasAssembledAudio, removeMeetingFiles } from "./files";
import { canAddSchedule } from "./schedule-review";
import { listMaterials, materialsMatch } from "./materials";
import { countTerm } from "./review-merge";
import type { CompletionState, TermReviewDto } from "./types";
import { renameSpeakersInReport } from "./speakers";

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
/**
 * Final report attempts per meeting (AI cost bound; `meeting_report.final_runs`): see ai.ts for what counts. Here, not
 * in ai.ts, so the page's detail can read it without pulling the server.ts graph in.
 */
export const MAX_FINAL_REPORTS = 5;
/** The final report was not regenerated: MAX_FINAL_REPORTS attempts were already made for this meeting (done + note). */
export const REPORT_LIMIT_MESSAGE = "보고서를 다시 만들 수 있는 횟수를 모두 썼어요";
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

export const STT_MODELS = ["large-v3-turbo", "large-v3"] as const;

/**
 * Read-side sanity bounds: a stored value outside them is clamped, a non-number falls back to the default. Wider
 * than the admin ranges below (tests and older rows may hold smaller values); the admin route enforces those.
 * `monthlyMinutesPerUser` 0 means "no limit" (R14), so its lower bound is 0.
 */
const RANGES: Record<string, [number, number]> = {
  maxMinutes: [1, 720],
  extendMinutes: [1, 120],
  warnBeforeMinutes: [1, 60],
  hardCapMinutes: [1, 720],
  maxConcurrent: [1, 10],
  monthlyMinutesPerUser: [0, 100000],
  interimMinutes: [1, 60],
  uploadMaxMinutes: [1, 720],
  uploadMaxBytes: [1024 * 1024, 10 * 1024 * 1024 * 1024],
};

type NumericSetting = Exclude<keyof MeetingSettings, "sttModel">;

/** What an administrator may set (PUT /api/admin/settings), inclusive integer ranges. */
export const MEETING_SETTING_LIMITS: Record<NumericSetting, [number, number]> = {
  maxMinutes: [10, 180],
  extendMinutes: [5, 60],
  warnBeforeMinutes: [1, 15],
  hardCapMinutes: [60, 600],
  maxConcurrent: [1, 6],
  monthlyMinutesPerUser: [0, 100000],
  interimMinutes: [1, 30],
  uploadMaxMinutes: [10, 600],
  uploadMaxBytes: [10 * 1024 * 1024, 4 * 1024 * 1024 * 1024],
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
      // below 1 → default, except a key whose range starts at 0 (monthly: 0 = no limit); then clamped into range
      out[k] = typeof v === "number" && Number.isFinite(v) && v >= Math.min(lo, 1) ? Math.min(hi, Math.max(lo, Math.round(v))) : d;
    } else out[k] = typeof v === "string" ? v : d;
  });
  if (!(STT_MODELS as readonly unknown[]).includes(out.sttModel)) out.sttModel = SETTING_DEFAULTS.sttModel;
  return out as MeetingSettings;
}

/**
 * Checks an admin's partial update against MEETING_SETTING_LIMITS (integers only, known keys only) and the
 * combined result (the hard cap may not be below the recording length). Throws VALIDATION; writes nothing.
 */
export function validateMeetingSettings(input: unknown, current: MeetingSettings): Partial<MeetingSettings> {
  const bad = (msg: string) => new AppError("VALIDATION", msg);
  if (!input || typeof input !== "object" || Array.isArray(input)) throw bad("회의 설정 형식이 올바르지 않습니다");
  const out: Partial<MeetingSettings> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (k === "sttModel") {
      if (!(STT_MODELS as readonly unknown[]).includes(v)) throw bad("음성 인식 모델이 올바르지 않습니다");
      out.sttModel = v as MeetingSettings["sttModel"];
      continue;
    }
    const range = (MEETING_SETTING_LIMITS as Record<string, [number, number] | undefined>)[k];
    if (!range) throw bad(`알 수 없는 회의 설정입니다: ${k.slice(0, 40)}`);
    const [lo, hi] = range;
    if (typeof v !== "number" || !Number.isInteger(v) || v < lo || v > hi) {
      throw bad(`${k} 값은 ${lo}~${hi} 사이의 정수여야 합니다`);
    }
    out[k as NumericSetting] = v;
  }
  const merged = { ...current, ...out };
  if (merged.hardCapMinutes < merged.maxMinutes) throw bad("최대 녹음 시간은 기본 녹음 시간보다 짧을 수 없습니다");
  return out;
}

/** Writes a validated partial update (one transaction). */
export async function saveMeetingSettings(db: DB, values: Partial<MeetingSettings>): Promise<void> {
  const entries = Object.entries(values);
  if (!entries.length) return;
  await db.transaction(async (tx) => {
    for (const [k, v] of entries) await setSetting(tx as unknown as DB, `meeting.${k}`, v);
  });
}

type Who = Pick<SessionUser, "id" | "role">;

async function roleOf(db: DB, u: Who, projectId: string): Promise<{ role: ProjectRole | null; ok: boolean }> {
  const role = await getProjectRole(db, u.id, projectId);
  if (role) return { role, ok: true };
  // Admins see every active project even without membership.
  return { role: null, ok: u.role === "admin" && !!(await getActiveProject(db, projectId)) };
}

const accessOf = (u: Who, role: ProjectRole | null): MeetingAccess =>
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

/**
 * Same rules as getMeetingAccess, from a user id (the user's admin flag is loaded here); null instead of NOT_FOUND
 * (unknown user, deleted meeting, or no project membership: a person invited to a map alone has none).
 */
export async function getMeetingAccessByUserId(
  db: DB,
  userId: string,
  meetingId: string,
): Promise<{ meeting: Meeting; access: MeetingAccess } | null> {
  const [u] = await db.select({ id: user.id, role: user.role }).from(user).where(eq(user.id, userId)).limit(1);
  if (!u) return null;
  const [m] = await db.select().from(meeting).where(and(eq(meeting.id, meetingId), isNull(meeting.deletedAt))).limit(1);
  if (!m) return null;
  const who: Who = { id: u.id, role: u.role === "admin" ? "admin" : "user" };
  const { role, ok } = await roleOf(db, who, m.projectId);
  return ok ? { meeting: m, access: accessOf(who, role) } : null;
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
  i: { projectId: string; title: string; source: "live" | "upload"; attendees: AttendeeInput[]; mapMode?: "auto" | "manual"; mapId?: string },
): Promise<Meeting> {
  if (typeof i.projectId !== "string" || !i.projectId) throw new AppError("VALIDATION", "잘못된 요청입니다");
  const { role, ok } = await roleOf(db, u, i.projectId);
  if (!ok) throw new AppError("FORBIDDEN", "회의를 시작할 권한이 없습니다");
  if (!canCreateMapInProject(u.role === "admin", role)) throw new AppError("FORBIDDEN", "회의를 시작할 권한이 없습니다");
  // the creator is billed for the meeting's STT and AI: their own `meeting` bundle
  await requireFeature(db, u.id, "meeting");
  if (i.source !== "live" && i.source !== "upload") throw new AppError("VALIDATION", "잘못된 요청입니다");
  const title = typeof i.title === "string" ? i.title.trim().slice(0, 120) : "";
  if (!title) throw new AppError("VALIDATION", "회의 제목을 입력해 주세요");
  if (i.mapMode !== undefined && i.mapMode !== "auto" && i.mapMode !== "manual") throw new AppError("VALIDATION", "잘못된 요청입니다");
  // an upload meeting has no recording to switch during: it is always auto
  const mapMode = i.source === "upload" ? "auto" : (i.mapMode ?? "auto");
  const attendees = await checkAttendees(db, i.projectId, i.attendees ?? []);
  const { maxMinutes } = await meetingSettings(db);
  // 음성회의로 전환: the existing map is linked now, so ensureMeetingMap never makes one
  if (i.mapId !== undefined) await checkAdoptable(db, u, i.projectId, i.mapId);
  const adopted = i.mapId !== undefined ? { mapId: i.mapId, mapLinkedAt: new Date(), mapAdopted: true } : {};
  try {
    return await db.transaction(async (tx) => {
      const [m] = await tx
        .insert(meeting)
        .values({ projectId: i.projectId, createdBy: u.id, title, source: i.source, mapMode, limitSec: maxMinutes * 60, ...adopted })
        .returning();
      if (attendees.length) await tx.insert(meetingAttendee).values(attendees.map((a) => ({ ...a, meetingId: m.id })));
      return m;
    });
  } catch (e) {
    // two people took the same map at once: meeting_map_live_uq lets one through
    if (i.mapId !== undefined && uniqueViolation(e)) throw new AppError("CONFLICT", ADOPT_TAKEN);
    throw e;
  }
}

/** The one-meeting-per-map index refused the insert (another unique index is a different error). */
function uniqueViolation(e: unknown): boolean {
  for (let x: unknown = e; x && typeof x === "object"; x = (x as { cause?: unknown }).cause) {
    const err = x as { code?: unknown; constraint?: unknown; message?: unknown };
    if (err.code === "23505" && (err.constraint === "meeting_map_live_uq" || String(err.message ?? "").includes("meeting_map_live_uq"))) return true;
  }
  return false;
}

export async function listMeetings(db: DB, u: SessionUser, projectId: string): Promise<MeetingListItem[]> {
  if (typeof projectId !== "string" || !projectId) throw new AppError("VALIDATION", "잘못된 요청입니다");
  const { ok } = await roleOf(db, u, projectId);
  if (!ok) throw new AppError("NOT_FOUND", "프로젝트를 찾을 수 없습니다");
  const rows = await db
    .select({ m: meeting })
    .from(meeting)
    .leftJoin(mapView, and(eq(mapView.mapId, meeting.mapId), eq(mapView.userId, u.id)))
    .where(and(eq(meeting.projectId, projectId), isNull(meeting.deletedAt)))
    // recently changed, or its map opened by me, whichever is later
    .orderBy(desc(sql`greatest(${meeting.updatedAt}, coalesce(${mapView.viewedAt}, ${meeting.updatedAt}))`), desc(meeting.createdAt));
  return rows.map(({ m: { speakerMap: _s, deletedAt: _d, ...rest } }) => rest);
}

export type CalendarMeeting = { id: string; title: string; status: (typeof meeting.$inferSelect)["status"]; day: string };

/**
 * Meetings in the user's own (member, not deleted) projects whose day falls in [from, to] (KST days):
 * the day it started, or the day it was made while it hasn't started.
 */
export async function listMeetingsForCalendar(db: DB, userId: string, from: string, to: string, projectId?: string): Promise<CalendarMeeting[]> {
  const start = new Date(`${from}T00:00:00+09:00`);
  const end = new Date(Date.parse(`${to}T00:00:00+09:00`) + 86_400_000);
  const at = sql`coalesce(${meeting.startedAt}, ${meeting.createdAt})`;
  // `at` is raw SQL, so drizzle can't map the bounds: encode them as the column does (UTC), or
  // node-postgres sends Node-local time that a `timestamp` compares 9h off

  const rows = await db
    .select({ id: meeting.id, title: meeting.title, status: meeting.status, startedAt: meeting.startedAt, createdAt: meeting.createdAt })
    .from(meeting)
    .innerJoin(projectMember, and(eq(projectMember.projectId, meeting.projectId), eq(projectMember.userId, userId)))
    .innerJoin(project, and(eq(project.id, meeting.projectId), isNull(project.deletedAt)))
    .where(and(isNull(meeting.deletedAt), gte(at, sql.param(start, meeting.createdAt)), lt(at, sql.param(end, meeting.createdAt)), projectId ? eq(meeting.projectId, projectId) : undefined))
    .orderBy(asc(at));
  return rows.map((r) => ({ id: r.id, title: r.title, status: r.status, day: toKstDay(r.startedAt ?? r.createdAt) }));
}

export async function getMeetingDetail(db: DB, u: SessionUser, meetingId: string) {
  const { meeting: m, access } = await getMeetingAccess(db, u, meetingId);
  const attendees = await db
    .select()
    .from(meetingAttendee)
    .where(eq(meetingAttendee.meetingId, meetingId))
    .orderBy(asc(meetingAttendee.name));
  const [r] = await db.select().from(meetingReport).where(eq(meetingReport.meetingId, meetingId)).limit(1);
  const segments = await transcriptOf(db, meetingId);
  // 🟣 occurrences: how often each `from` is in the final transcript now (never the recorded changes themselves)
  const finalTexts = segments.filter((g) => g.kind === "final").map((g) => g.text);
  const termReview: TermReviewDto[] = (r?.termReview ?? []).map((t) => {
    const dto: TermReviewDto & { applied?: unknown } = { ...t, occurrences: finalTexts.reduce((n, text) => n + countTerm(text, t.from, t.to), 0) };
    delete dto.applied; // whole segment texts: not for the page
    return dto;
  });
  // the meeting map is `meeting.mapId`; the report is null until the first interim or final report
  const report = r
    ? { interim: r.interim ?? null, final: r.final ?? null, review: r.review, schedules: r.schedules, termReview, completion: shownCompletion(r, m.status) }
    : null;
  const materialsChanged = await materialsChangedSince(db, r, meetingId);
  // the attempt bound is reached: 「자료로 다시 정리」 and 다시 시도 are not offered (final review Minor 10)
  const attemptsLeft = Math.max(0, MAX_FINAL_REPORTS - (r?.finalRuns ?? 0));
  // a map once linked but now deleted or purged: the manual switch is not offered (R4)
  const mapRow = m.mapLinkedAt ? await meetingMapRow(db, meetingId) : null;
  const mapGone = !!m.mapLinkedAt && (!mapRow || !!mapRow.deletedAt);
  return {
    meeting: m, attendees, access, report, mapGone, segments, materialsChanged, attemptsLeft,
    canAddSchedule: await canAddSchedule(db, u.id, m.projectId),
    materials: await listMaterials(db, meetingId),
    minutes: await listFiles(db, meetingId, "minutes"),
    // a finished meeting only: before that audio.wav may still be re-assembled
    hasRecording: m.status === "done" && (await hasAssembledAudio(meetingId)),
    storageEnabled: extensionFlags.storageEnabled(),
  };
}

/**
 * One-way switch of a recording live meeting to manual map mode: the AI stops touching the map (interim and final
 * keep writing the report). Manage access; no-op when already manual; the map must still exist (R4).
 */
export async function setManualMapMode(db: DB, u: SessionUser, meetingId: string): Promise<void> {
  const m = await requireManage(db, u, meetingId);
  if (m.mapMode === "manual") return;
  if (m.source !== "live" || m.status !== "recording") throw new AppError("CONFLICT", "지금은 바꿀 수 없어요");
  if (!m.mapLinkedAt) throw new AppError("CONFLICT", "회의 맵이 아직 없어서 직접 정리로 바꿀 수 없어요");
  const row = await meetingMapRow(db, meetingId);
  if (!row || row.deletedAt) throw new AppError("CONFLICT", "회의 맵이 지워져서 직접 정리로 바꿀 수 없어요");
  const r = await db
    .update(meeting)
    .set({ mapMode: "manual" })
    .where(and(eq(meeting.id, meetingId), eq(meeting.mapMode, "auto"), eq(meeting.status, "recording"), isNull(meeting.deletedAt)))
    .returning({ id: meeting.id });
  if (!r.length) {
    const [cur] = await db.select({ mapMode: meeting.mapMode }).from(meeting).where(eq(meeting.id, meetingId)).limit(1);
    if (cur?.mapMode === "manual") return;
    throw new AppError("CONFLICT", "지금은 바꿀 수 없어요");
  }
  publish(meetingId, { type: "mapMode", mapMode: "manual" });
}

/** The transcript shown on the meeting page: the final segments once the final pass wrote any, else the live ones. */
async function transcriptOf(db: DB, meetingId: string): Promise<SegmentDto[]> {
  const cols = {
    id: meetingSegment.id, kind: meetingSegment.kind, seq: meetingSegment.seq, startMs: meetingSegment.startMs,
    endMs: meetingSegment.endMs, text: meetingSegment.text, speaker: meetingSegment.speaker,
  };
  const of = (kind: "live" | "final") =>
    db
      .select(cols)
      .from(meetingSegment)
      .where(and(eq(meetingSegment.meetingId, meetingId), eq(meetingSegment.kind, kind)))
      .orderBy(asc(meetingSegment.seq));
  const final = await of("final");
  return final.length ? final : of("live");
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

/** The live map id when 지우기 sends the meeting to the trash with it (a live map the user may delete); else null. */
export async function trashableMapId(db: DB, u: SessionUser, meetingId: string): Promise<string | null> {
  const row = await meetingMapRow(db, meetingId);
  if (!row || row.deletedAt) return null;
  const access = await getMapAccess(db, u.id, row.id);
  return access && can(access, "deleteMap") ? row.id : null;
}

export async function deleteMeeting(db: DB, u: SessionUser, meetingId: string): Promise<void> {
  const m = await requireManage(db, u, meetingId);
  if (m.status === "recording") throw new AppError("CONFLICT", "녹음 중인 회의는 지울 수 없어요");
  // with a live map the user may delete, both go to the trash together (restorable); an adopted map stays
  const mapId = m.mapAdopted ? null : await trashableMapId(db, u, meetingId);
  if (mapId) return softDeleteMap(db, u.id, mapId);
  // no restorable path: hidden for good. Guarded so a recording that started after the check above is not cut off.
  const hidden = await db
    .update(meeting)
    .set({ deletedAt: new Date() })
    .where(and(eq(meeting.id, meetingId), isNull(meeting.deletedAt), sql`${meeting.status} <> 'recording'`))
    .returning({ id: meeting.id });
  if (!hidden.length) throw new AppError("CONFLICT", "녹음 중인 회의는 지울 수 없어요");
  await removeFilesWhere(db, { meetingId });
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
  // a new STT pass is billed to the creator (no creator: the requester, as the upload's quota check does)
  await requireFeature(db, m.createdBy ?? u.id, "meeting");
  if (m.status !== "queued") {
    if (m.status !== "done" && m.status !== "failed") throw new AppError("CONFLICT", "지금은 받아쓰기를 요청할 수 없어요");
    if (!(await hasAssembledAudio(meetingId))) throw new AppError("VALIDATION", AUDIO_MISSING_MESSAGE);
    const r = await db
      .update(meeting)
      .set({ status: "queued", progress: 0, error: null })
      .where(and(eq(meeting.id, meetingId), inArray(meeting.status, ["done", "failed"]), isNull(meeting.deletedAt)))
      .returning({ id: meeting.id });
    if (!r.length) throw new AppError("CONFLICT", "지금은 받아쓰기를 요청할 수 없어요");
    publish(meetingId, { type: "status", status: "queued", progress: 0, sttLive: m.sttLiveAvailable, mapId: m.mapId });
  }
  getRuntime().onRecordingFinished?.(meetingId);
}

const REORGANIZE_CONFLICT = "지금은 다시 정리할 수 없어요";
const REORGANIZE_UNCHANGED = "자료가 바뀌지 않아 다시 정리할 게 없어요";

/** Materials added or removed since the last final report (none stored on older meetings = no materials, R-d). */
async function materialsChangedSince(
  db: DB,
  r: { final: unknown; materialsHash: string | null } | undefined,
  meetingId: string,
): Promise<boolean> {
  return r?.final != null && !(await materialsMatch(db, meetingId, r.materialsHash)).same;
}

/**
 * The map completion as the page sees it. `running` (a reorganize in flight) shows its new outcome, else the state
 * before it, or `failed` once the meeting is `done` again without it ending. A claimed completion (`completion_ran_at`) with no state on a
 * `done` meeting was cut off by a restart between the claim and its save (Fable S1): `failed`, so 다시 시도 is offered.
 */
function shownCompletion(
  r: { completion: CompletionState | null; completionRanAt: Date | null },
  status: string,
): CompletionState | null {
  let c = r.completion ?? null;
  if (c?.state === "running") c = c.result ?? (status === "done" ? { state: "failed", at: c.at } : c.prev);
  if (!c && r.completionRanAt && status === "done") c = { state: "failed", at: r.completionRanAt.toISOString() };
  return c;
}

/**
 * 「자료로 다시 정리」 (scope `all`: the report and review again from the stored transcript, then the map completion) and
 * 「맵 정리 실패 · 다시 시도」 (scope `map`: the map completion only, offered while the last one failed). Manage access, a
 * `done` meeting, else CONFLICT; scope `all` only when the materials changed since the last final report (the rule the
 * page uses: Fable S3), scope `map` only while the shown completion is `failed`. In one transaction the meeting goes
 * `done → reporting` (conditional, progress 100) and the completion is marked `running` (with the state before it), so a
 * restart meanwhile ends `done` with the completion `failed` instead of a re-STT (queue resetStuck: Fable S2). Then it
 * is published and runtime.onReorganize runs it (server.ts graph: reorganizeMeeting), which always ends `done`.
 */
export async function requestReorganize(db: DB, u: SessionUser, meetingId: string, scope: "all" | "map"): Promise<void> {
  if (scope !== "all" && scope !== "map") throw new AppError("VALIDATION", "잘못된 요청입니다");
  const m = await requireManage(db, u, meetingId);
  // billed to the creator (no creator: the requester); refused before any status change
  await requireFeature(db, m.createdBy ?? u.id, "meeting");
  const run = getRuntime().onReorganize;
  if (m.status !== "done" || !run) throw new AppError("CONFLICT", REORGANIZE_CONFLICT);
  const [r] = await db.select().from(meetingReport).where(eq(meetingReport.meetingId, meetingId)).limit(1);
  if (!r) throw new AppError("CONFLICT", REORGANIZE_CONFLICT);
  if (r.finalRuns >= MAX_FINAL_REPORTS) throw new AppError("CONFLICT", REPORT_LIMIT_MESSAGE);
  const shown = shownCompletion(r, m.status);
  if (scope === "map" && shown?.state !== "failed") throw new AppError("CONFLICT", REORGANIZE_CONFLICT);
  if (scope === "all" && !(await materialsChangedSince(db, r, meetingId))) throw new AppError("CONFLICT", REORGANIZE_UNCHANGED);
  const running: CompletionState = { state: "running", prev: shown, at: new Date().toISOString() };
  const won = await db.transaction(async (tx) => {
    const w = await tx
      .update(meeting)
      .set({ status: "reporting", progress: 100, error: null })
      .where(and(eq(meeting.id, meetingId), eq(meeting.status, "done"), isNull(meeting.deletedAt)))
      .returning({ mapId: meeting.mapId, sttLive: meeting.sttLiveAvailable });
    if (w.length) await tx.update(meetingReport).set({ completion: running }).where(eq(meetingReport.meetingId, meetingId));
    return w;
  });
  if (!won.length) throw new AppError("CONFLICT", REORGANIZE_CONFLICT);
  publish(meetingId, { type: "status", status: "reporting", progress: 100, sttLive: won[0].sttLive, mapId: won[0].mapId });
  run(meetingId, scope);
}

/**
 * 되돌리기 of the map completion restored `versionId` (the restore is the version route's): the stored `done` state of
 * that version is marked `undone` (conditional on the version id, so an older banner cannot mark a newer completion)
 * and published, so a reload no longer offers 되돌리기 (Fable S7). Manage access; NOT_FOUND when nothing matches.
 */
export async function markCompletionUndone(db: DB, u: SessionUser, meetingId: string, versionId: string): Promise<void> {
  await requireManage(db, u, meetingId);
  const r = await db
    .update(meetingReport)
    .set({ completion: sql`${meetingReport.completion} || '{"undone":true}'::jsonb` })
    .where(
      and(
        eq(meetingReport.meetingId, meetingId),
        sql`${meetingReport.completion}->>'state' = 'done'`,
        sql`${meetingReport.completion}->>'versionId' = ${versionId}`,
      ),
    )
    .returning({ completion: meetingReport.completion });
  if (!r.length || !r[0].completion) throw new AppError("NOT_FOUND", "되돌린 맵 완성을 찾을 수 없어요");
  publish(meetingId, { type: "completion", completion: r[0].completion });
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

type Span = { startMs: number; endMs: number; speaker?: number | null };

/** Share of a new speaker's talk time (inside the old audio span) that must overlap one old speaker to inherit its name. */
export const SPEAKER_CARRY_SHARE = 0.5;

/**
 * R16a: a new diarization renumbers speakers, so names are carried by time overlap. For each new speaker the
 * old speaker it overlaps most (ms) gives its name, but only when that overlap is ≥ SPEAKER_CARRY_SHARE of the
 * new speaker's talk time inside the old segments' span; otherwise it stays unnamed. Many-to-one is allowed.
 */
export function carrySpeakerNames(old: Span[], oldMap: Record<string, string>, next: Span[]): Record<string, string> {
  if (!old.length || !Object.keys(oldMap).length) return {};
  const spanStart = Math.min(...old.map((o) => o.startMs));
  const spanEnd = Math.max(...old.map((o) => o.endMs));
  const named = old.filter((o) => Number.isInteger(o.speaker) && oldMap[String(o.speaker)]);
  const out: Record<string, string> = {};
  const speakers = new Set(next.map((g) => g.speaker).filter((x): x is number => Number.isInteger(x)));
  for (const sp of speakers) {
    const mine = next.filter((g) => g.speaker === sp);
    let talk = 0;
    for (const g of mine) talk += Math.max(0, Math.min(g.endMs, spanEnd) - Math.max(g.startMs, spanStart));
    if (talk <= 0) continue;
    const overlap = new Map<number, number>();
    for (const g of mine) {
      for (const o of named) {
        const x = Math.min(g.endMs, o.endMs) - Math.max(g.startMs, o.startMs);
        if (x > 0) overlap.set(o.speaker!, (overlap.get(o.speaker!) ?? 0) + x);
      }
    }
    let best: number | null = null;
    let bestMs = 0;
    for (const [o, ms] of overlap) if (ms > bestMs) [best, bestMs] = [o, ms];
    if (best !== null && bestMs >= SPEAKER_CARRY_SHARE * talk) out[String(sp)] = oldMap[String(best)];
  }
  return out;
}

/**
 * Replaces a meeting's final transcript atomically. A new diarization renumbers speakers, so the speaker map is
 * rebuilt in the same transaction from the old one by time overlap (carrySpeakerNames).
 */
export async function replaceFinalSegments(
  db: DB,
  meetingId: string,
  segments: { startMs: number; endMs: number; text: string; speaker?: number | null }[],
): Promise<void> {
  await db.transaction(async (tx) => {
    const finalOf = and(eq(meetingSegment.meetingId, meetingId), eq(meetingSegment.kind, "final"));
    const old = await tx
      .select({ startMs: meetingSegment.startMs, endMs: meetingSegment.endMs, speaker: meetingSegment.speaker })
      .from(meetingSegment)
      .where(finalOf);
    const [cur] = await tx.select({ speakerMap: meeting.speakerMap }).from(meeting).where(eq(meeting.id, meetingId));
    const speakerMap = carrySpeakerNames(old, cur?.speakerMap ?? {}, segments);
    await tx.delete(meetingSegment).where(finalOf);
    if (segments.length) {
      await tx.insert(meetingSegment).values(
        segments.map((g, seq) => ({
          meetingId, kind: "final" as const, seq,
          startMs: Math.round(g.startMs), endMs: Math.round(g.endMs), text: g.text, speaker: g.speaker ?? null,
        })),
      );
    }
    await tx.update(meeting).set({ speakerMap }).where(eq(meeting.id, meetingId));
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
  // the stored report text follows at once (DB only, no AI call); the meeting map follows through
  // runtime.onSpeakersNamed (the speakers route), since only the server.ts graph writes maps
  await renameSpeakersInReport(db, meetingId);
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

/**
 * Whether starting (addMinutes 0: the limit must not be used up yet) or adding a recording of `addMinutes` (it must
 * fit) goes over `meeting.monthlyMinutesPerUser`. A limit of 0 means no limit (R14): never reached.
 */
export async function monthlyLimitReached(db: DB, userId: string, now: Date, addMinutes: number): Promise<boolean> {
  const { monthlyMinutesPerUser: limit } = await meetingSettings(db);
  if (limit === 0) return false;
  const used = await monthlyMinutesUsed(db, userId, now);
  return addMinutes > 0 ? used + addMinutes > limit : used >= limit;
}
