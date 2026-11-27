import { getAuth } from "@/server/auth/auth";
import { requireAdmin } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { resetPassword } from "@/server/services/accounts";

export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const me = await requireAdmin(req.headers);
    const r = await resetPassword(getRuntime().db, getAuth(), me.id, (await ctx.params).id);
    return Response.json(r);
  } catch (e) {
    return errorResponse(e);
  }
}
