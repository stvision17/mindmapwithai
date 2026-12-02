import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { markCompletionUndone } from "@/server/meetings/service";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * `{ undone: versionId }`: the map completion's 되돌리기 restored that version (the restore itself is the version
 * route's), so the banner no longer offers it after a reload. Manage access.
 */
export async function POST(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id } = await params;
    const body = (await req.json().catch(() => null)) as { undone?: unknown } | null;
    const versionId = body?.undone;
    if (typeof versionId !== "string" || !versionId) throw new AppError("VALIDATION", "잘못된 요청입니다");
    await markCompletionUndone(getRuntime().db, me, id, versionId);
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
