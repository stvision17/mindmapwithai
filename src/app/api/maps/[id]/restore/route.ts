import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { restoreMap } from "@/server/services/maps";

export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const me = await requireUser(req.headers);
    await restoreMap(getRuntime().db, me.id, (await ctx.params).id);
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
