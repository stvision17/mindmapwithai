import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { deleteComment, resolveComment } from "@/server/services/comments";

export const dynamic = "force-dynamic";

/** `{ resolved: boolean }` — resolves (default) or reopens a comment. */
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    const comment = await resolveComment(getRuntime().db, me.id, (await ctx.params).id, b.resolved !== false);
    return Response.json({ comment });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const me = await requireUser(req.headers);
    await deleteComment(getRuntime().db, me.id, (await ctx.params).id);
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
