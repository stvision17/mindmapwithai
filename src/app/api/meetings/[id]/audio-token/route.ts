import { requireUser } from "@/server/auth/session";
import { getAuth } from "@/server/auth/auth";
import { errorResponse } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { collabSecret } from "@/server/collab/auth";
import { getMeetingAccess } from "@/server/meetings/service";
import { liveLimits, signMeetingToken } from "@/server/meetings/audio-auth";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * Short-lived (5 min) token for `/meeting-audio?token=…`, plus the limits the recorder enforces
 * itself while offline. Also issued after the recording ended, so late chunks can still be sent.
 */
export async function POST(req: Request, { params }: Ctx) {
  try {
    const me = await requireUser(req.headers);
    const { id } = await params;
    const db = getRuntime().db;
    const { meeting: m, access } = await getMeetingAccess(db, me, id);
    if (access !== "manage") throw new AppError("FORBIDDEN", "녹음할 권한이 없습니다");
    // `failed` stays allowed: late chunks may still complete a recording whose assembly failed
    if (m.source !== "live" || m.status === "uploading") {
      throw new AppError("VALIDATION", "녹음할 수 없는 회의입니다");
    }
    const { warnSec } = await liveLimits(db);
    const token = signMeetingToken(collabSecret(getAuth()), { meetingId: m.id, userId: me.id });
    return Response.json(
      { token, limitSec: m.limitSec, warnSec, startedAt: m.startedAt ? m.startedAt.toISOString() : null },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    return errorResponse(e);
  }
}
