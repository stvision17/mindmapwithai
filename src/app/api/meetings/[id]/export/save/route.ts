import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { isReportFormat, saveMinutes } from "@/server/meetings/report-export";

export const dynamic = "force-dynamic";

/** POST /api/meetings/{id}/export/save `{ format }` — keeps the report file in the project storage (manage access). */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id } = await ctx.params;
    const { format } = await readJson(req);
    if (!isReportFormat(format)) throw new AppError("VALIDATION", "지원하지 않는 형식입니다");
    return Response.json({ file: await saveMinutes(getRuntime().db, me, id, format) });
  } catch (e) {
    return errorResponse(e);
  }
}
