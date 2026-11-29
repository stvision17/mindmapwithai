import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { warmForMeeting } from "@/server/meetings/warm";

export const dynamic = "force-dynamic";

/**
 * Body `{ meetingId }`. Loads the live STT model ahead of a recording of that meeting (only a live meeting that is
 * ready or recording) and answers `{ sttUp }`. Needs manage access to the meeting; rate-limited (meetings/warm.ts).
 */
export async function POST(req: Request) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    return Response.json(await warmForMeeting(getRuntime().db, me, b.meetingId), { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}
