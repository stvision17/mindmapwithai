import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { listMapActivity } from "@/server/services/maps";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const sp = new URL(req.url).searchParams;
    const activity = await listMapActivity(getRuntime().db, me.id, {
      from: sp.get("from") ?? "",
      to: sp.get("to") ?? "",
    });
    return Response.json({ activity });
  } catch (e) {
    return errorResponse(e);
  }
}
