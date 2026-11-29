import { and, asc, eq, isNull, ne, or } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { mailPref, meeting, project, projectMember, scheduleItem, user } from "@/server/db/schema";
import { isValidContactEmail } from "@/lib/email";
import type { DigestItem } from "./compose";

export type MailKind = "invite" | "digest" | "meeting_report" | "signup";
export const MAIL_KINDS: readonly MailKind[] = ["invite", "digest", "meeting_report", "signup"];

export type MailPrefs = Record<MailKind, boolean>;

const KST_OFFSET_MS = 9 * 3_600_000; // Korea has no DST

/** { date: 'YYYY-MM-DD', hour: 0–23 } of `now` in Asia/Seoul. */
export function kstClock(now: Date): { date: string; hour: number } {
  const k = new Date(now.getTime() + KST_OFFSET_MS);
  return { date: k.toISOString().slice(0, 10), hour: k.getUTCHours() };
}

const DEFAULT_PREFS: MailPrefs = { invite: true, digest: true, meeting_report: true, signup: true };

export async function getMailPrefs(db: DB, userId: string): Promise<MailPrefs> {
  const [r] = await db.select().from(mailPref).where(eq(mailPref.userId, userId)).limit(1);
  return r ? { invite: r.invite, digest: r.digest, meeting_report: r.meetingReport, signup: r.signup } : { ...DEFAULT_PREFS };
}

/** Saves the given choices (others keep their value); the row is created on the first save. */
export async function setMailPrefs(db: DB, userId: string, patch: Partial<MailPrefs>): Promise<MailPrefs> {
  const next = { ...(await getMailPrefs(db, userId)), ...patch };
  const row = { invite: next.invite, digest: next.digest, meetingReport: next.meeting_report, signup: next.signup };
  await db.insert(mailPref).values({ userId, ...row }).onConflictDoUpdate({ target: mailPref.userId, set: row });
  return next;
}

/**
 * The address a mail of `kind` may go to right now, or null: account active and not banned, a valid contact
 * address, the kind switched on (signup: admins only). Checked at enqueue and again before sending.
 */
export async function recipientAddress(db: DB, userId: string, kind: MailKind): Promise<string | null> {
  const [u] = await db
    .select({
      status: user.status,
      banned: user.banned,
      role: user.role,
      contactEmail: user.contactEmail,
      invite: mailPref.invite,
      digest: mailPref.digest,
      meetingReport: mailPref.meetingReport,
      signup: mailPref.signup,
    })
    .from(user)
    .leftJoin(mailPref, eq(mailPref.userId, user.id))
    .where(eq(user.id, userId))
    .limit(1);
  if (!u || u.status !== "active" || u.banned) return null;
  if (!isValidContactEmail(u.contactEmail)) return null;
  if (kind === "signup" && u.role !== "admin") return null;
  const on = { invite: u.invite, digest: u.digest, meeting_report: u.meetingReport, signup: u.signup }[kind];
  if (on === false) return null; // null = no pref row = on
  return u.contactEmail;
}

/**
 * Today's digest lines for one user: schedule items, not done, starting or ending on `date`, in projects the user
 * has a project_member row in (admins get nothing extra), project not deleted. Titles only — never the memo.
 */
export async function digestItems(db: DB, userId: string, date: string): Promise<(DigestItem & { id: string })[]> {
  return db
    .select({
      id: scheduleItem.id,
      projectName: project.name,
      title: scheduleItem.title,
      startDate: scheduleItem.startDate,
      endDate: scheduleItem.endDate,
    })
    .from(scheduleItem)
    .innerJoin(project, eq(project.id, scheduleItem.projectId))
    .innerJoin(projectMember, and(eq(projectMember.projectId, project.id), eq(projectMember.userId, userId)))
    .where(
      and(
        isNull(project.deletedAt),
        ne(scheduleItem.status, "done"),
        or(eq(scheduleItem.startDate, date), eq(scheduleItem.endDate, date)),
      ),
    )
    .orderBy(asc(project.name), asc(scheduleItem.startDate), asc(scheduleItem.title), asc(scheduleItem.id));
}

/**
 * The meeting report mail may go to `userId`: the meeting is not deleted, they created it, its project is not deleted,
 * and they can still open it (a project_member row, or admin — the meeting access rule in meetings/service.ts).
 */
export async function canReceiveMeetingReport(db: DB, meetingId: string, userId: string): Promise<boolean> {
  const [r] = await db
    .select({ member: projectMember.userId, role: user.role })
    .from(meeting)
    .innerJoin(project, eq(project.id, meeting.projectId))
    .innerJoin(user, eq(user.id, userId))
    .leftJoin(projectMember, and(eq(projectMember.projectId, meeting.projectId), eq(projectMember.userId, userId)))
    .where(and(eq(meeting.id, meetingId), eq(meeting.createdBy, userId), isNull(meeting.deletedAt), isNull(project.deletedAt)))
    .limit(1);
  return !!r && (r.member !== null || r.role === "admin");
}
