import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { getMeetingDetail, setManualMapMode } from "@/server/meetings/service";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** One-way switch of a recording meeting's map to 직접 정리 (body `{ mapMode: "manual" }`); answers with the detail. */
export async function POST(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id } = await params;
    const b = await readJson(req);
    if (b.mapMode !== "manual") throw new AppError("VALIDATION", "잘못된 요청입니다");
    const db = getRuntime().db;
    await setManualMapMode(db, me, id);
    return Response.json(await getMeetingDetail(db, me, id));
  } catch (e) {
    return errorResponse(e);
  }
}
