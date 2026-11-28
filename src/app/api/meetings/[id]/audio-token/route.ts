import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { getAuth } from "@/server/auth/auth";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { collabSecret } from "@/server/collab/auth";
import { issueAudioToken } from "@/server/meetings/audio-auth";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * Short-lived (5 min) token for `/meeting-audio?token=…`, plus the limits the recorder enforces
 * itself while offline. Also issued after the recording ended, so late chunks can still be sent.
 */
export async function POST(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id } = await params;
    const body = await issueAudioToken(getRuntime().db, collabSecret(getAuth()), me, id);
    return Response.json(body, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}
