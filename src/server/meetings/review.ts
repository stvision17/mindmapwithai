import { and, eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { meetingReport, meetingSegment } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { getMeetingAccess } from "./service";
import type { ReviewAction, ReviewItem } from "./types";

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
