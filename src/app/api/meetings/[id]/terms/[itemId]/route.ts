import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { applyTerm } from "@/server/meetings/review";
import { getMeetingDetail } from "@/server/meetings/service";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; itemId: string }> };

/** Body: `{ action: "accept" | "skip" | "revert" }` or `{ action: "edit", text }` for one 🟣 term item. Answers with the meeting detail. */
export async function POST(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id, itemId } = await params;
    const b = await readJson(req);
    if (b.action !== "accept" && b.action !== "edit" && b.action !== "skip" && b.action !== "revert") throw new AppError("VALIDATION", "잘못된 요청입니다");
    if (b.action === "edit" && typeof b.text !== "string") throw new AppError("VALIDATION", "바꿀 말을 입력해 주세요");
    const db = getRuntime().db;
    await applyTerm(db, me, id, itemId, b.action, b.action === "edit" ? (b.text as string) : undefined);
    return Response.json(await getMeetingDetail(db, me, id));
  } catch (e) {
    return errorResponse(e);
  }
}
