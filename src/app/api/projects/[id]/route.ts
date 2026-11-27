import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { softDeleteProject } from "@/server/services/projects";

export const dynamic = "force-dynamic";

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const me = await requireUser(req.headers);
    await softDeleteProject(getRuntime().db, me.id, (await ctx.params).id);
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
