import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { AppError } from "@/server/errors";
import { removeMember, setMemberRole, type ProjectRole } from "@/server/services/projects";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; userId: string }> };

export async function PUT(req: Request, ctx: Ctx) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    if (typeof b.role !== "string") throw new AppError("VALIDATION", "역할이 필요합니다");
    const { id, userId } = await ctx.params;
    await setMemberRole(getRuntime().db, me.id, id, userId, b.role as ProjectRole);
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function DELETE(req: Request, ctx: Ctx) {
  try {
    const me = await requireUser(req.headers);
    const { id, userId } = await ctx.params;
    await removeMember(getRuntime().db, me.id, id, userId);
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
