import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { restoreVersion } from "@/server/services/versions";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const me = await requireUser(req.headers);
    const { id } = await ctx.params;
    if (!UUID.test(id)) throw new AppError("NOT_FOUND", "버전을 찾을 수 없습니다");
    const rt = getRuntime();
    if (!rt.collab) throw new AppError("NOT_FOUND", "실시간 서버가 준비되지 않았습니다");
    await restoreVersion(rt.db, rt.collab, me.id, id);
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
