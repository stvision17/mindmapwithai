import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { setFavorite } from "@/server/services/maps";

export const dynamic = "force-dynamic";

export async function PUT(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    if (typeof b.on !== "boolean") throw new AppError("VALIDATION", "on 은 true 또는 false 여야 합니다");
    await setFavorite(getRuntime().db, me.id, (await ctx.params).id, b.on);
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
