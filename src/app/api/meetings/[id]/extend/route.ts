import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** Adds `meeting.extendMinutes` to the recording limit, up to `meeting.hardCapMinutes`. */
export async function POST(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id } = await params;
    const audio = getRuntime().meetingAudio;
    if (!audio) throw new AppError("STT_UNAVAILABLE", "녹음 서버를 사용할 수 없습니다");
    return Response.json(await audio.extend(me, id));
  } catch (e) {
    return errorResponse(e);
  }
}
