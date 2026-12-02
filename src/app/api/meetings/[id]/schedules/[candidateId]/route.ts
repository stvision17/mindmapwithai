import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { approveSchedule, cancelSchedule, skipSchedule } from "@/server/meetings/schedule-review";
import { getMeetingDetail } from "@/server/meetings/service";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; candidateId: string }> };

/**
 * Body: `{ action: "approve", title, startDate, endDate }`, `{ action: "skip" }` or `{ action: "cancel" }` for one
 * schedule candidate of the final report. Answers with the meeting detail.
 */
export async function POST(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id, candidateId } = await params;
    const b = await readJson(req);
    const db = getRuntime().db;
    if (b.action === "approve") {
      if (typeof b.title !== "string" || typeof b.startDate !== "string" || typeof b.endDate !== "string") {
        throw new AppError("VALIDATION", "제목과 날짜를 입력해 주세요");
      }
      await approveSchedule(db, me, id, candidateId, { title: b.title, startDate: b.startDate, endDate: b.endDate });
    } else if (b.action === "skip") await skipSchedule(db, me, id, candidateId);
    else if (b.action === "cancel") await cancelSchedule(db, me, id, candidateId);
    else throw new AppError("VALIDATION", "잘못된 요청입니다");
    return Response.json(await getMeetingDetail(db, me, id));
  } catch (e) {
    return errorResponse(e);
  }
}
