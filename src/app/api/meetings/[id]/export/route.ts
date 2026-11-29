import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { isExportFormat } from "@/server/export";
import { contentDisposition } from "@/server/export/filename";
import { exportMeeting } from "@/server/meetings/report-export";

export const dynamic = "force-dynamic";

/** GET /api/meetings/{id}/export?format=md|docx|pptx|hwpx — a file download of the final report; view access is enough. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id } = await ctx.params;
    const format = new URL(req.url).searchParams.get("format");
    if (!isExportFormat(format)) throw new AppError("VALIDATION", "지원하지 않는 형식입니다");
    const r = await exportMeeting(getRuntime().db, me, id, format);
    return new Response(new Uint8Array(r.body), {
      headers: {
        "Content-Type": r.contentType,
        "Content-Disposition": contentDisposition(r.filename),
        "Content-Length": String(r.body.length),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (e) {
    return errorResponse(e);
  }
}
