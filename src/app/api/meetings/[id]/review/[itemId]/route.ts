import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { applyReview } from "@/server/meetings/review";
import { getMeetingDetail } from "@/server/meetings/service";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; itemId: string }> };

/** Body: `{ action: "accept" | "revert" }` for one transcript review item. Answers with the meeting detail. */
export async function POST(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id, itemId } = await params;
    const b = await readJson(req);
    if (b.action !== "accept" && b.action !== "revert") throw new AppError("VALIDATION", "잘못된 요청입니다");
    const db = getRuntime().db;
    await applyReview(db, me, id, itemId, b.action);
    return Response.json(await getMeetingDetail(db, me, id));
  } catch (e) {
    return errorResponse(e);
  }
}
