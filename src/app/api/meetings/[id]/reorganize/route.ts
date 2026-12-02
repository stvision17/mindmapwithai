import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { requestReorganize } from "@/server/meetings/service";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * 「자료로 다시 정리」 (`{ scope: "all" }`) and 「맵 정리 실패 · 다시 시도」 (`{ scope: "map" }`) of a `done` meeting; manage
 * access. The work runs in the server.ts graph, reached only through the runtime hook requestReorganize calls.
 */
export async function POST(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id } = await params;
    const body = (await req.json().catch(() => null)) as { scope?: unknown } | null;
    const scope = body?.scope;
    if (scope !== "all" && scope !== "map") throw new AppError("VALIDATION", "잘못된 요청입니다");
    await requestReorganize(getRuntime().db, me, id, scope);
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
