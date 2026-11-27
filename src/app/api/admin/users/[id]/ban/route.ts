import { getAuth } from "@/server/auth/auth";
import { requireAdmin } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { setBanned } from "@/server/services/accounts";

export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const me = await requireAdmin(req.headers);
    const b = await readJson(req);
    await setBanned(
      getRuntime().db,
      getAuth(),
      me.id,
      (await ctx.params).id,
      b.banned === true,
      typeof b.reason === "string" ? b.reason : undefined,
    );
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
