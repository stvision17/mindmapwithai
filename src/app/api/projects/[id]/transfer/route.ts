import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { AppError } from "@/server/errors";
import { transferOwnership } from "@/server/services/projects";

export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    if (typeof b.toUserId !== "string") throw new AppError("VALIDATION", "대상 사용자가 필요합니다");
    await transferOwnership(getRuntime().db, me.id, (await ctx.params).id, b.toUserId);
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
