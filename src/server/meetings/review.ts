import { and, asc, eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { meetingReport, meetingSegment } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { getMeetingAccess } from "./service";
import { countTerm, replaceTerm, reportString, setReportString, termInReport } from "./review-merge";
import type { ReviewAction, ReviewItem, TermAction, TermChange, TermReviewItem } from "./types";

/**
 * Accepts, reverts or edits one item of the final report's transcript review (manage access). Next routes import this
 * module, never ai.ts.
 * - accept, an item with a suggestion (fix, or a flag edited earlier): its `original` in the segment becomes the `suggestion`.
 * - revert, an accepted item with a suggestion: the `suggestion` goes back to the `original`.
 * - edit (직접 수정, any kind): the words now in the segment (the accepted suggestion, else the original) become `text`;
 *   the item stores `text` as its suggestion, `edited: true`, state accepted.
 * - accept on a flag without a suggestion (확인함): only the state changes.
 * Repeating the current state is a no-op. CONFLICT when the segment no longer holds the words to replace.
 */
export async function applyReview(
  db: DB,
  user: SessionUser,
  meetingId: string,
  itemId: string,
  action: ReviewAction,
  text?: string,
): Promise<void> {
  if (action !== "accept" && action !== "revert" && action !== "edit") throw new AppError("VALIDATION", "잘못된 요청입니다");
  const { access } = await getMeetingAccess(db, user, meetingId);
  if (access !== "manage") throw new AppError("FORBIDDEN", "회의를 수정할 권한이 없습니다");
  const typed = action === "edit" ? (typeof text === "string" ? text.trim() : "") : "";
  if (action === "edit" && (!typed || typed.length > MAX_EDIT_CHARS)) throw new AppError("VALIDATION", EDIT_MESSAGE);
  await db.transaction(async (tx) => {
    const [rep] = await tx.select().from(meetingReport).where(eq(meetingReport.meetingId, meetingId)).limit(1).for("update");
    const review: ReviewItem[] = rep?.review ?? [];
    const k = review.findIndex((r) => r.id === itemId);
    if (k < 0) throw new AppError("NOT_FOUND", "검토 항목을 찾을 수 없습니다");
    const item = review[k];
    if (action === "edit" && typed === item.original) throw new AppError("VALIDATION", EDIT_MESSAGE);
    const next: ReviewItem["state"] = action === "revert" ? "reverted" : "accepted";
    if (action !== "edit" && item.state === next) return;
    // [from, to]: the words to find in the segment and what they become; null = only the state changes
    let swap: [string, string] | null = null;
    if (action === "edit") swap = [item.state === "accepted" && item.suggestion ? item.suggestion : item.original, typed];
    else if (item.suggestion) {
      if (action === "accept") swap = [item.original, item.suggestion];
      else if (item.state === "accepted") swap = [item.suggestion, item.original];
    }
    if (swap) {
      const [from, to] = swap;
      const [seg] = await tx
        .select()
        .from(meetingSegment)
        .where(and(eq(meetingSegment.id, item.segmentId), eq(meetingSegment.meetingId, meetingId)))
        .limit(1);
      if (!seg) throw new AppError("NOT_FOUND", "문장을 찾을 수 없습니다");
      if (!seg.text.includes(from)) throw new AppError("CONFLICT", "문장이 바뀌어서 적용할 수 없어요");
      // a function replacement: `$&`, `$$`… in the words are text, not patterns
      await tx.update(meetingSegment).set({ text: seg.text.replace(from, () => to) }).where(eq(meetingSegment.id, seg.id));
    }
    const changed: ReviewItem = action === "edit" ? { ...item, suggestion: typed, edited: true, state: "accepted" } : { ...item, state: next };
    const updated = review.map((r, i) => (i === k ? changed : r));
    await tx.update(meetingReport).set({ review: updated }).where(eq(meetingReport.meetingId, meetingId));
  });
}

const MAX_EDIT_CHARS = 2000;
const EDIT_MESSAGE = "고칠 말을 입력해 주세요";

const TERM_DONE_MESSAGE = "이미 처리한 용어예요";
const TERM_NOWHERE_MESSAGE = "바꿀 곳이 없어요";
const TERM_EDIT_MESSAGE = "바꿀 말을 입력해 주세요";
const MAX_TERM_CHARS = 100;

type Report = NonNullable<typeof meetingReport.$inferSelect.final>;

/**
 * The later edit that changed a place this term changed, so that reverting this term first would leave its words
 * behind (M1): another accepted term whose record for the same place starts from this term's `after`, or an accepted
 * 🔵/🔴 item whose words, put back, give this term's `after`. null when no such edit is found (the place was changed some
 * other way, e.g. a regenerated report: it keeps its text).
 */
function laterEdit(
  self: TermReviewItem,
  c: TermChange,
  where: "segments" | "report",
  current: string,
  terms: TermReviewItem[],
  review: ReviewItem[],
): string | null {
  for (const t of terms) {
    if (t.id === self.id || t.state !== "accepted") continue;
    if ((t.applied?.[where] ?? []).some((o) => o.key === c.key && o.before === c.after)) return `${t.from} → ${t.to}`;
  }
  if (where === "segments") {
    for (const r of review) {
      if (r.state !== "accepted" || !r.suggestion || String(r.seq) !== c.key || !current.includes(r.suggestion)) continue;
      const original = r.original;
      if (current.replace(r.suggestion, () => original) === c.after) return `${r.original} → ${r.suggestion}`;
    }
  }
  return null;
}

/**
 * 🟣 용어 검토 (manage access): accept / edit (직접 수정: the typed words become `to`) / skip / revert one term item.
 * - accept and edit (from open, skipped or reverted; accepted is a CONFLICT): every `from` in all final segments and
 *   the final report becomes `to` (replaceTerm: plain text, applied once), each change recorded on the item; CONFLICT
 *   when neither holds `from` (the map is not looked at: it is written after commit). After commit, the meeting
 *   map's node texts and notes go through runtime.meetingMapTerms (server.ts), never awaited under the row lock, and
 *   the node changes are stored in a second small update.
 * - revert (accepted only; otherwise nothing happens): each recorded change whose place still holds its `after` gets
 *   its `before` back. When a later accepted term or 🔵/🔴 item changed one of those places again, nothing changes and
 *   the answer is a CONFLICT naming it (revert that one first). Places changed some other way keep their text. The
 *   map's nodes likewise (a person may have edited them), after commit.
 * - skip (open or reverted; accepted is a CONFLICT): the state only.
 * A failing map write is logged: the transcript and report change stands.
 */
export async function applyTerm(
  db: DB,
  user: SessionUser,
  meetingId: string,
  itemId: string,
  action: TermAction,
  text?: string,
): Promise<void> {
  if (action !== "accept" && action !== "edit" && action !== "skip" && action !== "revert") throw new AppError("VALIDATION", "잘못된 요청입니다");
  const { access } = await getMeetingAccess(db, user, meetingId);
  if (access !== "manage") throw new AppError("FORBIDDEN", "회의를 수정할 권한이 없습니다");
  const typed = action === "edit" ? (typeof text === "string" ? text.trim() : "") : "";
  if (action === "edit" && (!typed || typed.length > MAX_TERM_CHARS)) throw new AppError("VALIDATION", TERM_EDIT_MESSAGE);

  type MapWork = { apply: [string, string] } | { revert: TermChange[] };
  const work: { map: MapWork | null } = { map: null };
  await db.transaction(async (tx) => {
    const [rep] = await tx.select().from(meetingReport).where(eq(meetingReport.meetingId, meetingId)).limit(1).for("update");
    const terms: TermReviewItem[] = rep?.termReview ?? [];
    const k = terms.findIndex((t) => t.id === itemId);
    if (!rep || k < 0) throw new AppError("NOT_FOUND", "용어 항목을 찾을 수 없습니다");
    const item = terms[k];
    const save = (changed: TermReviewItem, final: Report | null) =>
      tx
        .update(meetingReport)
        .set({ termReview: terms.map((t, i) => (i === k ? changed : t)), ...(final ? { final } : {}) })
        .where(eq(meetingReport.meetingId, meetingId));

    if (action === "skip") {
      if (item.state === "skipped") return;
      if (item.state === "accepted") throw new AppError("CONFLICT", TERM_DONE_MESSAGE);
      await save({ ...item, state: "skipped" }, null);
      return;
    }
    const segs = await tx
      .select({ id: meetingSegment.id, seq: meetingSegment.seq, text: meetingSegment.text })
      .from(meetingSegment)
      .where(and(eq(meetingSegment.meetingId, meetingId), eq(meetingSegment.kind, "final")))
      .orderBy(asc(meetingSegment.seq));

    if (action === "revert") {
      if (item.state !== "accepted") return;
      const applied = item.applied ?? { segments: [], report: [], nodes: [] };
      const bySeq = new Map(segs.map((g) => [String(g.seq), g]));
      // check every place before writing anything: a revert that cannot be complete changes nothing
      const blocked = (c: TermChange, where: "segments" | "report", current: string | undefined) => {
        if (current === undefined || current === c.after) return;
        const later = laterEdit(item, c, where, current, terms, rep.review);
        if (later) throw new AppError("CONFLICT", `나중에 바꾼 ‘${later}’ 항목을 먼저 되돌려 주세요`);
      };
      for (const c of applied.segments) blocked(c, "segments", bySeq.get(c.key)?.text);
      for (const c of applied.report) blocked(c, "report", rep.final ? reportString(rep.final, c.key) : undefined);
      for (const c of applied.segments) {
        const g = bySeq.get(c.key);
        if (g && g.text === c.after) await tx.update(meetingSegment).set({ text: c.before }).where(eq(meetingSegment.id, g.id));
      }
      let final = rep.final ?? null;
      for (const c of applied.report) if (final && reportString(final, c.key) === c.after) final = setReportString(final, c.key, c.before);
      const rest: TermReviewItem = { ...item, state: "reverted" };
      delete rest.applied;
      await save(rest, final !== rep.final ? final : null);
      work.map = { revert: applied.nodes };
      return;
    }

    if (item.state === "accepted") throw new AppError("CONFLICT", TERM_DONE_MESSAGE);
    const from = item.from;
    const to = action === "edit" ? typed : item.to;
    if (to === from) throw new AppError("VALIDATION", TERM_EDIT_MESSAGE);
    const segments: TermChange[] = [];
    for (const g of segs) {
      if (!countTerm(g.text, from, to)) continue;
      const next = replaceTerm(g.text, from, to);
      await tx.update(meetingSegment).set({ text: next }).where(eq(meetingSegment.id, g.id));
      segments.push({ key: String(g.seq), before: g.text, after: next });
    }
    const inReport = rep.final ? termInReport(rep.final, from, to) : null;
    const final = inReport?.report ?? null;
    const report = inReport?.changes ?? [];
    if (!segments.length && !report.length) throw new AppError("CONFLICT", TERM_NOWHERE_MESSAGE);
    await save(
      { ...item, to, ...(action === "edit" ? { edited: true } : {}), state: "accepted", applied: { segments, report, nodes: [] } },
      report.length ? final : null,
    );
    work.map = { apply: [from, to] };
  });

  const hook = getRuntime().meetingMapTerms;
  const done = work.map;
  if (!done || !hook) return;
  const undo = (nodes: TermChange[]) =>
    hook.revert(meetingId, user.id, nodes).catch((e) => console.error(`[meetings] ${meetingId} term not reverted in the map`, e));
  if ("revert" in done) {
    if (done.revert.length) await undo(done.revert);
    return;
  }
  const [from, to] = done.apply;
  let nodes: TermChange[] = [];
  try {
    nodes = await hook.apply(meetingId, user.id, from, to);
  } catch (e) {
    console.error(`[meetings] ${meetingId} term not applied to the map`, e);
  }
  if (!nodes.length) return;
  // the node changes join the item while it is still this accept; a revert or another accept meanwhile: undo them
  const kept = await db.transaction(async (tx) => {
    const [rep] = await tx.select().from(meetingReport).where(eq(meetingReport.meetingId, meetingId)).limit(1).for("update");
    const terms: TermReviewItem[] = rep?.termReview ?? [];
    const k = terms.findIndex((t) => t.id === itemId);
    const item = terms[k];
    if (!item || item.state !== "accepted" || item.to !== to || !item.applied || item.applied.nodes.length) return false;
    const changed: TermReviewItem = { ...item, applied: { ...item.applied, nodes } };
    await tx.update(meetingReport).set({ termReview: terms.map((t, i) => (i === k ? changed : t)) }).where(eq(meetingReport.meetingId, meetingId));
    return true;
  });
  if (!kept) await undo(nodes);
}
