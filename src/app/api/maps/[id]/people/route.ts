import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { listMapPeople } from "@/server/services/maps";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ id: string }> };

/** Nicknames for the recent-edit tooltips: project and map members plus anyone who stamped a node. */
export async function GET(req: Request, ctx: Ctx) {
  try {
    const me = await requireUser(req.headers);
    const { id } = await ctx.params;
    const rt = getRuntime();
    return Response.json({ people: await listMapPeople(rt.db, rt.collab ?? null, me.id, id) });
  } catch (e) {
    return errorResponse(e);
  }
}
