import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { requestTranscription } from "@/server/meetings/service";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** 「받아쓰기 요청」: queues the full pass again (done / failed, or a nudge for queued); manage access. */
export async function POST(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id } = await params;
    // the queue (server.ts graph) is reached only through the runtime hook requestTranscription calls
    await requestTranscription(getRuntime().db, me, id);
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
