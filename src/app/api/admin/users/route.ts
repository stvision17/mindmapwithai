import { requireAdmin } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { listUsers } from "@/server/services/accounts";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    await requireAdmin(req.headers);
    const sp = new URL(req.url).searchParams;
    const s = sp.get("status");
    const users = await listUsers(getRuntime().db, {
      status: s === "pending" || s === "active" ? s : undefined,
      query: sp.get("query") ?? undefined,
    });
    return Response.json({ users });
  } catch (e) {
    return errorResponse(e);
  }
}
