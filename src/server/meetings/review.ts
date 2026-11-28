import { and, eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { meetingReport, meetingSegment } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { getMeetingAccess } from "./service";
import type { ReviewItem } from "./types";

/**
 * Accepts or reverts one item of the final report's transcript review (manage access). Next routes import this
 * module, never ai.ts.
 * - fix, accept: the item's `original` in its segment becomes the `suggestion`.
 * - fix, revert: an accepted fix's `suggestion` goes back to the `original`.
 * - flag: only the item's state changes (a flag has no suggestion).
 * Repeating the current state is a no-op. CONFLICT when the segment no longer holds the words to replace.
 */
export async function applyReview(
  db: DB,
  user: SessionUser,
  meetingId: string,
  itemId: string,
  action: "accept" | "revert",
): Promise<void> {
  if (action !== "accept" && action !== "revert") throw new AppError("VALIDATION", "잘못된 요청입니다");
  const { access } = await getMeetingAccess(db, user, meetingId);
  if (access !== "manage") throw new AppError("FORBIDDEN", "회의를 수정할 권한이 없습니다");
  await db.transaction(async (tx) => {
    const [rep] = await tx.select().from(meetingReport).where(eq(meetingReport.meetingId, meetingId)).limit(1);
    const review: ReviewItem[] = rep?.review ?? [];
    const k = review.findIndex((r) => r.id === itemId);
    if (k < 0) throw new AppError("NOT_FOUND", "검토 항목을 찾을 수 없습니다");
    const item = review[k];
    const next: ReviewItem["state"] = action === "accept" ? "accepted" : "reverted";
    if (item.state === next) return;
    if (item.kind === "fix" && item.suggestion) {
      const [seg] = await tx
        .select()
        .from(meetingSegment)
        .where(and(eq(meetingSegment.id, item.segmentId), eq(meetingSegment.meetingId, meetingId)))
        .limit(1);
      if (!seg) throw new AppError("NOT_FOUND", "문장을 찾을 수 없습니다");
      // accept replaces the original (whatever the old state); revert undoes only an applied fix
      const [from, to] = action === "accept" ? [item.original, item.suggestion] : [item.suggestion, item.original];
      const applies = action === "accept" || item.state === "accepted";
      if (applies) {
        if (!seg.text.includes(from)) throw new AppError("CONFLICT", "문장이 바뀌어서 적용할 수 없어요");
        // a function replacement: `$&`, `$$`… in a suggestion are text, not patterns
        await tx.update(meetingSegment).set({ text: seg.text.replace(from, () => to) }).where(eq(meetingSegment.id, seg.id));
      }
    }
    const updated = review.map((r, i) => (i === k ? { ...r, state: next } : r));
    await tx.update(meetingReport).set({ review: updated }).where(eq(meetingReport.meetingId, meetingId));
  });
}
