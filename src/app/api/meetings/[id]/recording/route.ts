import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { contentDisposition } from "@/server/export/filename";
import { getMeetingAccess } from "@/server/meetings/service";
import { openRecording } from "@/server/meetings/files";

export const dynamic = "force-dynamic";

/** GET /api/meetings/{id}/recording — 「녹음 받기」: the whole recording as WAV; view access is enough. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id } = await ctx.params;
    const { meeting: m } = await getMeetingAccess(getRuntime().db, me, id);
    if (m.status !== "done") throw new AppError("CONFLICT", "회의가 끝난 뒤에 받을 수 있어요");
    const r = await openRecording(id);
    if (!r) throw new AppError("NOT_FOUND", "녹음 파일을 찾을 수 없어요");
    return new Response(r.stream, {
      headers: {
        "Content-Type": "audio/wav",
        "Content-Disposition": contentDisposition(`${[...m.title].slice(0, 100).join("")}.wav`),
        "Content-Length": String(r.size),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (e) {
    return errorResponse(e);
  }
}
