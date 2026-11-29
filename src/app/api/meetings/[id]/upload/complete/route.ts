import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { completeUpload } from "@/server/meetings/upload";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** Assembles the uploaded parts, checks the audio and queues the meeting for transcription. */
export async function POST(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id } = await params;
    return Response.json(await completeUpload(getRuntime().db, me, id));
  } catch (e) {
    return errorResponse(e);
  }
}
