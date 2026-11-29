import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { meeting, meetingAttendee, meetingReport } from "@/server/db/schema";
import type { MeetingReport } from "./types";

/**
 * Speaker labels and names. DB only and free of Yjs/collab code: the AI 정리하기 context (Next-bundled) and the
 * meeting AI (server.ts graph) both use it.
 */

/** `mm:ss` of a transcript time (minutes may pass 99 on very long meetings). */
export function mmss(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** Whole-token `화자n`: `화자1` never matches inside `화자12`. */
export const SPEAKER_TOKEN = /화자(\d+)(?!\d)/g;

/**
 * The label of a speaker index: the mapped attendee's name, else `화자{index+1}`; null for no speaker.
 * `speakerMap` is `meeting.speakerMap` (index as string → attendee id), `nameOf` attendee id → name.
 */
export function speakerLabel(sp: number | null, speakerMap: Record<string, string>, nameOf: Map<string, string>): string | null {
  if (sp === null || !Number.isInteger(sp)) return null;
  const attendee = speakerMap[String(sp)];
  return (attendee && nameOf.get(attendee)) || `화자${sp + 1}`;
}

/** The meeting's attendee names by id. */
export async function attendeeNames(db: DB, meetingId: string): Promise<Map<string, string>> {
  const rows = await db.select({ id: meetingAttendee.id, name: meetingAttendee.name }).from(meetingAttendee).where(eq(meetingAttendee.meetingId, meetingId));
  return new Map(rows.map((a) => [a.id, a.name]));
}

/** `화자n` number (1-based) → name, for every mapped speaker of the meeting. Empty when nothing is mapped. */
export async function speakerNames(db: DB, meetingId: string): Promise<Map<number, string>> {
  const [m] = await db.select({ speakerMap: meeting.speakerMap }).from(meeting).where(eq(meeting.id, meetingId)).limit(1);
  const out = new Map<number, string>();
  if (!m || !Object.keys(m.speakerMap).length) return out;
  const nameOf = await attendeeNames(db, meetingId);
  for (const [k, attendee] of Object.entries(m.speakerMap)) {
    const idx = Number(k);
    const name = nameOf.get(attendee);
    if (Number.isInteger(idx) && idx >= 0 && name) out.set(idx + 1, name);
  }
  return out;
}

/** Replaces whole-token `화자n` with the name mapped for n; unmapped numbers stay. Names are inserted as plain text. */
export function renameSpeakerTokens(text: string, names: Map<number, string>): string {
  if (!names.size || !text.includes("화자")) return text;
  return text.replace(SPEAKER_TOKEN, (whole, n: string) => names.get(Number(n)) ?? whole);
}

function renameReport(r: MeetingReport, names: Map<number, string>): MeetingReport {
  const f = (s: string) => renameSpeakerTokens(s, names);
  return {
    summary: r.summary.map(f),
    decisions: r.decisions.map(f),
    todos: r.todos.map((t) => ({
      ...t,
      task: f(t.task),
      ...(t.owner !== undefined ? { owner: f(t.owner) } : {}),
      ...(t.due !== undefined ? { due: f(t.due) } : {}),
    })),
  };
}

/**
 * After speakers are named: `화자n` in the stored interim and final report text (summary, decisions, todos) becomes
 * the mapped name. No AI call. Review items are left alone: their `original`/`suggestion` quote segment text.
 * One-way: a name written here is not changed back if the speaker is later mapped to someone else.
 *
 * Fix I-1: read and write happen in one transaction holding the row lock (`select … for update`), and only the
 * columns that changed are written. A concurrent final save (an upsert, which takes the same row lock) therefore
 * runs entirely before or after it and is never overwritten by an older renamed copy. The final pass renames its
 * own report after saving it (names saved while it ran). `afterRead` is a test hook (runs after the locked read).
 */
export async function renameSpeakersInReport(db: DB, meetingId: string, o: { afterRead?: () => void } = {}): Promise<void> {
  const names = await speakerNames(db, meetingId);
  if (!names.size) return;
  await db.transaction(async (tx) => {
    const [r] = await tx
      .select({ interim: meetingReport.interim, final: meetingReport.final })
      .from(meetingReport)
      .where(eq(meetingReport.meetingId, meetingId))
      .limit(1)
      .for("update");
    o.afterRead?.();
    if (!r) return;
    const set: { interim?: MeetingReport; final?: MeetingReport } = {};
    const interim = r.interim ? renameReport(r.interim, names) : null;
    const final = r.final ? renameReport(r.final, names) : null;
    if (interim && JSON.stringify(interim) !== JSON.stringify(r.interim)) set.interim = interim;
    if (final && JSON.stringify(final) !== JSON.stringify(r.final)) set.final = final;
    if (!Object.keys(set).length) return;
    await tx.update(meetingReport).set(set).where(eq(meetingReport.meetingId, meetingId));
  });
}
