import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { disconnect } from "@/server/storage/connect";

export const dynamic = "force-dynamic";

/** DELETE: 「연결 끊기」 of the user's own Google Drive connection. */
export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const me = await requireUser(req.headers);
    const { id } = await ctx.params;
    await disconnect(getRuntime().db, me, id);
    return new Response(null, { status: 204 });
  } catch (e) {
    return errorResponse(e);
  }
}
