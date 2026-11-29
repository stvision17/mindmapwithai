import { and, eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { map, meeting, meetingReport, project, user } from "@/server/db/schema";
import { toKstDay } from "@/server/time";
import { appBaseUrl, errInfo, mailConfig, warnNoAppUrl } from "./config";
import { composeInvite, composeMeetingReport, composeSignup } from "./compose";
import { enqueueMail, inviteKey, reportKey, signupKey } from "./outbox";
import { canReceiveMeetingReport } from "./recipients";

/**
 * Event hooks. Each is best-effort: it never throws (a mail problem must not fail an invite, a signup or a meeting
 * report) and is a no-op while mail is off or APP_URL is missing. Called after the event's own write committed.
 */
async function guarded(what: string, fn: (base: string) => Promise<void>): Promise<void> {
  try {
    if (!mailConfig()) return;
    const base = appBaseUrl();
    if (!base) return warnNoAppUrl();
    await fn(base);
  } catch (e) {
    console.error(`[mail] ${what} not queued: ${errInfo(e)}`);
  }
}

const nameOf = async (db: DB, userId: string) =>
  (await db.select({ name: user.name }).from(user).where(eq(user.id, userId)).limit(1))[0]?.name ?? "";

export function notifyInvite(
  db: DB,
  o: { actorId: string; inviteeId: string; target: "project" | "map"; targetId: string },
  now: Date = new Date(),
): Promise<void> {
  return guarded("invite", async (base) => {
    if (o.actorId === o.inviteeId) return;
    const [t] =
      o.target === "project"
        ? await db.select({ name: project.name }).from(project).where(eq(project.id, o.targetId)).limit(1)
        : await db.select({ name: map.title }).from(map).where(eq(map.id, o.targetId)).limit(1);
    if (!t) return;
    const mail = composeInvite(base, {
      inviter: await nameOf(db, o.actorId),
      targetKind: o.target,
      targetId: o.targetId,
      targetName: t.name,
    });
    await enqueueMail(
      db,
      { kind: "invite", userId: o.inviteeId, dedupeKey: inviteKey(o.target, o.targetId, o.inviteeId, toKstDay(now)), ...mail },
      now,
    );
  });
}

/** A pending signup → every active, non-banned admin with an address (≤ 10 per admin per hour, see enqueueMail). */
export function notifySignup(db: DB, newUserId: string, now: Date = new Date()): Promise<void> {
  return guarded("signup", async (base) => {
    const [u] = await db.select({ name: user.name, username: user.username }).from(user).where(eq(user.id, newUserId)).limit(1);
    if (!u) return;
    const admins = await db
      .select({ id: user.id })
      .from(user)
      .where(and(eq(user.role, "admin"), eq(user.status, "active"), eq(user.banned, false)));
    const mail = composeSignup(base, { nickname: u.name, username: u.username ?? "" });
    for (const a of admins) {
      await enqueueMail(db, { kind: "signup", userId: a.id, dedupeKey: signupKey(newUserId, a.id), ...mail }, now);
    }
  });
}

/** The final report was saved: tell the meeting's creator. Keyed by the run count, so a re-run mails again. */
export function notifyMeetingReport(db: DB, meetingId: string, now: Date = new Date()): Promise<void> {
  return guarded("meeting report", async (base) => {
    const [m] = await db
      .select({ title: meeting.title, createdBy: meeting.createdBy, deletedAt: meeting.deletedAt, runs: meetingReport.finalRuns })
      .from(meeting)
      .leftJoin(meetingReport, eq(meetingReport.meetingId, meeting.id))
      .where(eq(meeting.id, meetingId))
      .limit(1);
    if (!m?.createdBy || m.deletedAt) return;
    if (!(await canReceiveMeetingReport(db, meetingId, m.createdBy))) return; // left the project (re-checked at send)
    await enqueueMail(
      db,
      {
        kind: "meeting_report",
        userId: m.createdBy,
        dedupeKey: reportKey(meetingId, m.runs ?? 0),
        ...composeMeetingReport(base, { meetingId, title: m.title }),
      },
      now,
    );
  });
}
