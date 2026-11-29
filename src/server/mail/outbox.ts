import { and, asc, count, eq, gt, inArray, isNull, lt, lte } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { mailOutbox, map, mapMember, project, projectMember } from "@/server/db/schema";
import { appBaseUrl, errInfo, mailConfig, sendErrorReason, type MailTransport } from "./config";
import { composeDigest, type Mail } from "./compose";
import { canReceiveMeetingReport, digestItems, kstClock, recipientAddress, type MailKind } from "./recipients";

/** Due rows claimed per tick. */
export const CLAIM_LIMIT = 20;
/** A claimed row is pushed this far ahead while it is being sent (a crash mid-send retries after it). */
const LEASE_MS = 5 * 60_000;
/** Wait after the 1st, 2nd and 3rd failure; the 4th failure gives up (`dead`). */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000] as const;
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
export const PURGE_AFTER_MS = 30 * 86_400_000;
/** Signup alerts per admin per hour. */
export const SIGNUP_ALERTS_PER_HOUR = 10;

// ---- dedupe keys (also carry the target that is re-checked before sending) ----

export const inviteKey = (target: "project" | "map", targetId: string, userId: string, date: string) =>
  `invite:${target}:${targetId}:${userId}:${date}`;
export const digestKey = (userId: string, date: string) => `digest:${userId}:${date}`;
export const reportKey = (meetingId: string, run: number) => `report:${meetingId}:${run}`;
export const signupKey = (newUserId: string, adminId: string) => `signup:${newUserId}:${adminId}`;

export interface EnqueueInput extends Mail {
  kind: MailKind;
  userId: string;
  dedupeKey: string;
}

/**
 * Queues one mail (insert … on conflict (dedupe_key) do nothing). A no-op when mail is off, the user has no valid
 * address, the account is not active, or the kind is switched off. The address is fixed now and re-checked at send.
 */
export async function enqueueMail(db: DB, m: EnqueueInput, now: Date = new Date()): Promise<void> {
  if (!mailConfig()) return;
  const to = await recipientAddress(db, m.userId, m.kind);
  if (!to) return;
  if (m.kind === "signup") {
    const [{ n }] = await db
      .select({ n: count() })
      .from(mailOutbox)
      .where(
        and(
          eq(mailOutbox.userId, m.userId),
          eq(mailOutbox.kind, "signup"),
          gt(mailOutbox.createdAt, new Date(now.getTime() - 3_600_000)),
        ),
      );
    if (n >= SIGNUP_ALERTS_PER_HOUR) return;
  }
  await db
    .insert(mailOutbox)
    .values({
      kind: m.kind,
      userId: m.userId,
      toAddr: to,
      subject: m.subject,
      text: m.text,
      html: m.html,
      dedupeKey: m.dedupeKey,
      nextAt: now,
      createdAt: now,
    })
    .onConflictDoNothing({ target: mailOutbox.dedupeKey });
}

type Row = typeof mailOutbox.$inferSelect;
type Check = { ok: true; mail?: Mail } | { ok: false; reason: string };

/** Send-time re-check (Review Focus 2 / 5): recipient still valid and unchanged, still allowed to see the target. */
async function recheck(db: DB, row: Row, now: Date): Promise<Check> {
  const to = await recipientAddress(db, row.userId, row.kind);
  if (!to) return { ok: false, reason: "받는 사람 조건이 바뀜 (계정·주소·받기 설정)" };
  if (to !== row.toAddr) return { ok: false, reason: "연락용 이메일이 바뀜" };
  const parts = row.dedupeKey.split(":");
  if (row.kind === "invite") {
    const [, target, targetId] = parts;
    const still =
      target === "project"
        ? await db
            .select({ id: project.id })
            .from(projectMember)
            .innerJoin(project, eq(project.id, projectMember.projectId))
            .where(and(eq(projectMember.projectId, targetId), eq(projectMember.userId, row.userId), isNull(project.deletedAt)))
            .limit(1)
        : await db
            .select({ id: map.id })
            .from(mapMember)
            .innerJoin(map, eq(map.id, mapMember.mapId))
            .innerJoin(project, eq(project.id, map.projectId))
            .where(and(eq(mapMember.mapId, targetId), eq(mapMember.userId, row.userId), isNull(map.deletedAt), isNull(project.deletedAt)))
            .limit(1);
    return still.length ? { ok: true } : { ok: false, reason: "더 이상 멤버가 아님" };
  }
  if (row.kind === "digest") {
    // a digest can list several projects: rebuilt now, so items of a project the user has left are never sent
    const date = parts[2];
    // a digest left pending past its day (server down, mail switched off) would arrive labelled "today": drop it
    if (date !== kstClock(now).date) return { ok: false, reason: "지난 날짜의 아침 알림" };
    const base = appBaseUrl();
    if (!base) return { ok: false, reason: "APP_URL 없음" };
    const items = await digestItems(db, row.userId, date);
    if (!items.length) return { ok: false, reason: "보낼 일정이 없음" };
    return { ok: true, mail: composeDigest(base, date, items) };
  }
  if (row.kind === "meeting_report") {
    return (await canReceiveMeetingReport(db, parts[1], row.userId))
      ? { ok: true }
      : { ok: false, reason: "회의를 볼 수 없음 (삭제됐거나 멤버가 아님)" };
  }
  return { ok: true }; // signup: recipientAddress already required an admin
}

/** Claims up to CLAIM_LIMIT due rows (FOR UPDATE SKIP LOCKED) and leases them, in one short transaction. */
async function claim(db: DB, now: Date): Promise<Row[]> {
  return db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    const due = await t
      .select({ id: mailOutbox.id })
      .from(mailOutbox)
      .where(and(eq(mailOutbox.status, "pending"), lte(mailOutbox.nextAt, now)))
      .orderBy(asc(mailOutbox.nextAt))
      .limit(CLAIM_LIMIT)
      .for("update", { skipLocked: true });
    if (!due.length) return [];
    return t
      .update(mailOutbox)
      .set({ nextAt: new Date(now.getTime() + LEASE_MS) })
      .where(inArray(mailOutbox.id, due.map((d) => d.id)))
      .returning();
  });
}

const dead = (db: DB, id: string, reason: string) =>
  db.update(mailOutbox).set({ status: "dead", lastError: reason }).where(eq(mailOutbox.id, id));

/**
 * One worker pass: send due mail, retry failures after 1 / 5 / 30 min, give up on the 4th failure. `shouldStop` is
 * checked before each row (shutdown): rows not reached stay leased and come due again after the lease. Without an
 * injected `now` every timestamp (lease, retry, sent_at) is the wall clock at that moment.
 */
export async function runOutboxOnce(
  db: DB,
  transport: MailTransport,
  now?: Date,
  shouldStop: () => boolean = () => false,
): Promise<{ sent: number; retried: number; dead: number }> {
  const clock = () => now ?? new Date();
  const res = { sent: 0, retried: 0, dead: 0 };
  const cfg = mailConfig();
  if (!cfg) return res;
  const fail = async (row: Row, e: unknown) => {
    const attempts = row.attempts + 1;
    const code = (e as { code?: unknown } | null)?.code;
    const reason = `${sendErrorReason(e)}${typeof code === "string" ? ` (${code})` : ""}`;
    if (attempts >= MAX_ATTEMPTS) {
      await db.update(mailOutbox).set({ status: "dead", attempts, lastError: reason }).where(eq(mailOutbox.id, row.id));
      res.dead++;
    } else {
      await db
        .update(mailOutbox)
        .set({ attempts, lastError: reason, nextAt: new Date(clock().getTime() + RETRY_DELAYS_MS[attempts - 1]) })
        .where(eq(mailOutbox.id, row.id));
      res.retried++;
    }
  };
  for (const row of await claim(db, clock())) {
    if (shouldStop()) break;
    let check: Check;
    try {
      check = await recheck(db, row, clock());
    } catch (e) {
      await fail(row, e); // a DB hiccup is retried like a send failure, never dropped
      continue;
    }
    if (!check.ok) {
      await dead(db, row.id, check.reason);
      res.dead++;
      continue;
    }
    const mail = check.mail ?? row;
    try {
      await transport.sendMail({ from: cfg.from, to: row.toAddr, subject: mail.subject, text: mail.text, html: mail.html });
    } catch (e) {
      await fail(row, e);
      continue;
    }
    res.sent++;
    try {
      await db
        .update(mailOutbox)
        .set({ status: "sent", sentAt: clock(), lastError: null, subject: mail.subject, text: mail.text, html: mail.html })
        .where(eq(mailOutbox.id, row.id));
    } catch (e) {
      // sent but not recorded: the row stays leased and may go out once more after the lease; keep the pass going
      console.error(`[mail] ${row.id} sent but not marked: ${errInfo(e)}`);
    }
  }
  return res;
}

/** Deletes sent / given-up rows older than 30 days. Returns the number removed. */
export async function purgeOutbox(db: DB, now: Date = new Date()): Promise<number> {
  const rows = await db
    .delete(mailOutbox)
    .where(and(inArray(mailOutbox.status, ["sent", "dead"]), lt(mailOutbox.createdAt, new Date(now.getTime() - PURGE_AFTER_MS))))
    .returning({ id: mailOutbox.id });
  return rows.length;
}

/** Admin status line: counts by status. */
export async function outboxCounts(db: DB): Promise<{ pending: number; sent: number; dead: number }> {
  const rows = await db.select({ status: mailOutbox.status, n: count() }).from(mailOutbox).groupBy(mailOutbox.status);
  const out = { pending: 0, sent: 0, dead: 0 };
  for (const r of rows) out[r.status] = r.n;
  return out;
}
