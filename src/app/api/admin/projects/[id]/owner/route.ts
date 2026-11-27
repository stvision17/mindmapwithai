import { requireAdmin } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { reassignOwner } from "@/server/services/projects";

export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const me = await requireAdmin(req.headers);
    const b = await readJson(req);
    if (typeof b.userId !== "string") throw new AppError("VALIDATION", "대상 사용자가 필요합니다");
    await reassignOwner(getRuntime().db, me.id, (await ctx.params).id, b.userId);
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
