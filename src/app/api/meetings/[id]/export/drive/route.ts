import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { isReportFormat } from "@/server/meetings/report-export";
import { googleConfigured } from "@/server/storage/google";
import { saveMinutesToDrive } from "@/server/storage/personal";

export const dynamic = "force-dynamic";

/** POST `{ format }` — 「내 드라이브에 저장」: the report file into my Google Drive (view access; no project record). */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    assertMeetingsEnabled();
    if (!googleConfigured()) throw new AppError("NOT_FOUND", "찾을 수 없습니다");
    const me = await requireUser(req.headers);
    const { id } = await ctx.params;
    const { format } = await readJson(req);
    if (!isReportFormat(format)) throw new AppError("VALIDATION", "지원하지 않는 형식입니다");
    return Response.json(await saveMinutesToDrive(getRuntime().db, me, id, format));
  } catch (e) {
    return errorResponse(e);
  }
}
